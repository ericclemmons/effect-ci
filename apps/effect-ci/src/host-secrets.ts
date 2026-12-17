// Operator-configured secrets for the standalone host: the GitHub Actions
// `secrets.*` story. The operator sets each one once on the host Worker
// (`cf workers secrets bulk-edit`, see SELF-HOST.md), then redeploys:
//
//   EFFECT_CI_SECRET_GITHUB_TOKEN   → CI.secret("GITHUB_TOKEN")
//   EFFECT_CI_OUTBOUND_CREDENTIAL   → injected for credential.ci
//
// `EFFECT_CI_SECRET_<NAME>` reaches only the project workflow's command as
// `<NAME>` (as a GitHub step's `env:`), where `CI.secret("<NAME>")` resolves it.
// Never argv, never a snapshot or Workflow checkpoint value; the host scrubs every
// value from command output (secretValues), and CI.secret keeps the variable from
// the commands the CLI runs. `EFFECT_CI_OUTBOUND_CREDENTIAL` never enters a container: the host
// substitutes it on outbound requests to the fixed `credential.ci` capability.
import { WorkerEntrypoint } from "cloudflare:workers";
import { WorkspaceContainer as Base } from "@effect-ci/github-cloudflare";
import { credentialRequest } from "@effect-ci/cloudflare/credential-proxy";
import { taskCacheRequest } from "./task-cache.ts";

const prefix = "EFFECT_CI_SECRET_";

export interface HostSecretsEnvironment { readonly EFFECT_CI_OUTBOUND_CREDENTIAL?: string; readonly TASK_CACHE?: R2Bucket }

/** `{ NAME: value }` for every `EFFECT_CI_SECRET_NAME` Worker secret. */
export const hostSecrets = (environment: object): Record<string, string> =>
  Object.fromEntries(Object.entries(environment).flatMap(([key, value]) => {
    const name = key.slice(prefix.length);
    return key.startsWith(prefix) && /^[A-Z_][A-Z0-9_]*$/.test(name) && typeof value === "string" && value ? [[name, value]] : [];
  }));

/** The host's credential.ci capability. Its upstream is host-internal: it accepts
 * exactly the operator's credential, so a success bit proves the host injected it. */
export class CredentialOutbound extends WorkerEntrypoint<HostSecretsEnvironment> {
  override fetch(request: Request): Promise<Response> {
    const secret = this.env.EFFECT_CI_OUTBOUND_CREDENTIAL;
    if (!secret) return Promise.resolve(new Response("Credential capability not configured on this host", { status: 403 }));
    return credentialRequest(request, async () => secret, async incoming =>
      new Response(null, { status: incoming.headers.get("authorization") === `Bearer ${secret}` ? 200 : 403 }));
  }
}

/** An installed workspace (standalone-program.ts installedWorkspace): streamed both ways. */
const installedWorkspace = async (request: Request, bucket: R2Bucket, name: string, write: boolean): Promise<Response> => {
  if (request.method === "GET") {
    const object = await bucket.get(name);
    return object ? new Response(object.body, { headers: { "content-type": "application/zstd", "content-length": String(object.size) } })
      : new Response("Not found", { status: 404 });
  }
  if (request.method !== "PUT") return new Response("Method not allowed", { status: 405 });
  if (!write) return new Response("This host stores installed workspaces from its own trusted runs only", { status: 403 });
  const size = Number(request.headers.get("content-length"));
  if (!request.body || !Number.isSafeInteger(size) || size <= 0 || size > 2 * 1024 ** 3) return new Response("A sized body up to 2 GiB is required", { status: 411 });
  await bucket.put(name, request.body);
  return new Response(null, { status: 204 });
};

/** The host's cache.ci capability over the TASK_CACHE bucket: Vite+'s remote task cache and installed workspaces.
 * `write` is the host's per-command grant (WorkspaceContainer.configureOutbound). */
export class TaskCacheOutbound extends WorkerEntrypoint<HostSecretsEnvironment, { readonly write?: boolean }> {
  override fetch(request: Request): Promise<Response> {
    const bucket = this.env.TASK_CACHE;
    if (!bucket) return Promise.resolve(new Response("Task cache not configured on this host", { status: 404 }));
    const workspace = /^\/workspace\/([0-9a-f]{64}\.tar\.zst)$/.exec(new URL(request.url).pathname);
    if (workspace) return installedWorkspace(request, bucket, `workspace/${workspace[1]}`, this.ctx.props.write === true);
    return taskCacheRequest(request, new URL(request.url).pathname, {
      get: async name => { const object = await bucket.get(name); return object ? new Uint8Array(await object.arrayBuffer()) : undefined; },
      put: async (name, bytes) => { await bucket.put(name, bytes); },
    }, this.ctx.props.write === true);
  }
}

export class WorkspaceContainer extends Base {
  protected override secretValues(): ReadonlyArray<string> {
    const environment = this.env as HostSecretsEnvironment;
    return [...Object.values(hostSecrets(environment)),
      ...(environment.EFFECT_CI_OUTBOUND_CREDENTIAL ? [environment.EFFECT_CI_OUTBOUND_CREDENTIAL] : [])];
  }
  protected override async configureOutbound(environment?: Record<string, string>): Promise<void> {
    await super.configureOutbound(environment);
    const exports = this.ctx.exports as unknown as Record<"CredentialOutbound" | "TaskCacheOutbound", (options?: object) => Fetcher>;
    await this.ctx.container!.interceptOutboundHttp("credential.ci", exports.CredentialOutbound({}));
    // Reads for every command; stores only when the host's environment for this one says so.
    if ((this.env as HostSecretsEnvironment).TASK_CACHE) await this.ctx.container!.interceptOutboundHttp("cache.ci",
      exports.TaskCacheOutbound({ props: { write: environment?.VP_REMOTE_CACHE === "read-write" } }));
  }
}
