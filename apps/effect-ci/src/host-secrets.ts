// Operator-configured secrets for the standalone host: the GitHub Actions
// `secrets.*` story. The operator sets each one once on the host Worker
// (`cf workers secrets bulk-edit`, see SELF-HOST.md), then redeploys:
//
//   EFFECT_CI_SECRET_GITHUB_TOKEN   → CI.Secret("GITHUB_TOKEN")
//   EFFECT_CI_OUTBOUND_CREDENTIAL   → injected for credential.ci
//
// `EFFECT_CI_SECRET_<NAME>` reaches only the project workflow's command as
// `<NAME>` (as a GitHub step's `env:`), where `CI.Secret("<NAME>")` resolves it.
// Never argv, never a snapshot or Workflow checkpoint value; the host scrubs every
// value from command output (secretValues), and CI.Secret keeps the variable from
// the commands the CLI runs. `EFFECT_CI_OUTBOUND_CREDENTIAL` never enters a container: the host
// substitutes it on outbound requests to the fixed `credential.ci` capability.
import { WorkerEntrypoint } from "cloudflare:workers";
import { WorkspaceContainer as Base } from "@effect-ci-testbed/github-cloudflare";
import { credentialRequest } from "@effect-ci-testbed/cloudflare/credential-proxy";

const prefix = "EFFECT_CI_SECRET_";

export interface HostSecretsEnvironment { readonly EFFECT_CI_OUTBOUND_CREDENTIAL?: string }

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

export class WorkspaceContainer extends Base {
  protected override secretValues(): ReadonlyArray<string> {
    const environment = this.env as HostSecretsEnvironment;
    return [...Object.values(hostSecrets(environment)),
      ...(environment.EFFECT_CI_OUTBOUND_CREDENTIAL ? [environment.EFFECT_CI_OUTBOUND_CREDENTIAL] : [])];
  }
  protected override async configureOutbound(): Promise<void> {
    await super.configureOutbound();
    const outbound = (this.ctx.exports as unknown as { CredentialOutbound: (options?: object) => Fetcher }).CredentialOutbound({});
    await this.ctx.container!.interceptOutboundHttp("credential.ci", outbound);
  }
}
