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
import { artifactsRepoName, type ArtifactsEnvironment } from "./artifacts-push.ts";

const prefix = "EFFECT_CI_SECRET_";

export interface HostSecretsEnvironment { readonly EFFECT_CI_OUTBOUND_CREDENTIAL?: string; readonly TASK_CACHE?: R2Bucket }

/** `{ NAME: value }` for every `EFFECT_CI_SECRET_NAME` Worker secret. */
export const hostSecrets = (environment: object): Record<string, string> =>
  Object.fromEntries(Object.entries(environment).flatMap(([key, value]) => {
    const name = key.slice(prefix.length);
    return key.startsWith(prefix) && /^[A-Z_][A-Z0-9_]*$/.test(name) && typeof value === "string" && value ? [[name, value]] : [];
  }));

/** `environment` with each of `names` it sets listed in EFFECT_CI_ENV, the allowlist `CI.env` reads. */
export const allowSecrets = (environment: Record<string, string>, names: ReadonlyArray<string>): Record<string, string> => {
  const allowed = [...new Set(names)].filter(name => environment[name]);
  return allowed.length ? { ...environment, EFFECT_CI_ENV: allowed.join(",") } : environment;
};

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

/** The files a locked install reads at the repository root, by Git blob hash. */
const installInputs = new Set(["package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", "package-lock.json", "npm-shrinkwrap.json",
  "yarn.lock", "bun.lock", "bun.lockb", ".npmrc"]);

/** The host's cache.ci capability: Vite+'s remote task cache over the TASK_CACHE bucket.
 * `write` is the host's per-command grant (WorkspaceContainer.configureOutbound). */
export class TaskCacheOutbound extends WorkerEntrypoint<HostSecretsEnvironment, { readonly write?: boolean }> {
  override fetch(request: Request): Promise<Response> {
    const bucket = this.env.TASK_CACHE;
    if (!bucket) return Promise.resolve(new Response("Task cache not configured on this host", { status: 404 }));
    return taskCacheRequest(request, new URL(request.url).pathname, {
      get: async name => { const object = await bucket.get(name); return object ? new Uint8Array(await object.arrayBuffer()) : undefined; },
      put: async (name, bytes) => { await bucket.put(name, bytes); },
    }, this.ctx.props.write === true);
  }
}

export class WorkspaceContainer extends Base {
  /** A commit's installed workspace: its root lockfile and install inputs, read from Artifacts
   * before its container starts. The install command checks every manifest itself. */
  protected override async installedSnapshotKey(repository: string, revision: string): Promise<string | undefined> {
    const environment = this.env as ArtifactsEnvironment;
    const repo = artifactsRepoName(environment, repository);
    if (!repo || !environment.ARTIFACTS || !/^[0-9a-f]{40}$/.test(revision)) return undefined;
    using artifacts = await environment.ARTIFACTS.get(repo);
    const commit = await artifacts.readCommit(revision);
    const inputs = commit && (await artifacts.readTree(commit.treeHash))?.filter(entry => installInputs.has(entry.name))
      .map(entry => [entry.name, entry.hash] as const).sort(([a], [b]) => a < b ? -1 : 1);
    if (!inputs?.some(([name]) => /lock/.test(name))) return undefined;
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(inputs)));
    return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
  }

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
