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
// the commands the CLI runs. A secret the operator lists hosts for
// (`EFFECT_CI_SECRET_HOSTS_<NAME>`, secret-proxy.ts) never enters the container at all: its
// commands see a placeholder, which the host replaces on HTTPS to those hosts only.
// `EFFECT_CI_OUTBOUND_CREDENTIAL` never enters a container either: the host
// substitutes it on outbound requests to the fixed `credential.ci` capability.
import { WorkerEntrypoint } from "cloudflare:workers";
import { WorkspaceContainer as Base } from "@effect-ci/github-cloudflare";
import type { SpanLog, SupersedeOptions } from "@effect-ci/cloudflare";
import { credentialRequest } from "@effect-ci/cloudflare/credential-proxy";
import { namespacedStore, taskCacheRequest } from "./task-cache.ts";
import { artifactsRepoName, firstParents, runEnded, type ArtifactsEnvironment } from "./artifacts-push.ts";
import { DeploymentProxy, deploymentToken } from "./deployment-proxy.ts";
import { SecretProxy, secretHosts, secretPlaceholder, writtenForms } from "./secret-proxy.ts";

const prefix = "EFFECT_CI_SECRET_";
/** Which secrets the running command was granted: names, never a value. */
const grantKey = "secret-grant";

export interface HostSecretsEnvironment {
  readonly EFFECT_CI_OUTBOUND_CREDENTIAL?: string; readonly TASK_CACHE?: R2Bucket; readonly EFFECT_CI_DEPLOY_ACCOUNT_ID?: string; readonly EFFECT_CI_HOST_NAME?: string;
}

/** `{ NAME: value }` for every `EFFECT_CI_SECRET_NAME` Worker secret. `EFFECT_CI_SECRET_HOSTS_NAME`
 * lists a secret's hosts (secret-proxy.ts); it is not a secret itself. */
export const hostSecrets = (environment: object): Record<string, string> =>
  Object.fromEntries(Object.entries(environment).flatMap(([key, value]) => {
    const name = key.slice(prefix.length);
    return key.startsWith(prefix) && !name.startsWith("HOSTS_") && /^[A-Z_][A-Z0-9_]*$/.test(name) && typeof value === "string" && value
      ? [[name, value]] : [];
  }));

/** What the host's Workflow hands a command's Container: the placeholder of each secret with hosts, never its value.
 * The Container's own Object holds the value, and the two may not have the same one just after a change. */
export const handedSecrets = (environment: object): Record<string, string> => {
  const hosts = secretHosts(environment);
  return Object.fromEntries(Object.entries(hostSecrets(environment)).map(([name, value]) => [name, hosts[name] ? secretPlaceholder(name) : value]));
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

/** The host's cache.ci capability: Vite+'s remote task cache over the TASK_CACHE bucket, one
 * prefix per run (task-cache.ts taskCacheNamespace). `write` and `reads` are the
 * host's per-command grant (WorkspaceContainer.configureOutbound): the run's own. */
export class TaskCacheOutbound extends WorkerEntrypoint<HostSecretsEnvironment, { readonly write?: string; readonly reads?: ReadonlyArray<string> }> {
  override fetch(request: Request): Promise<Response> {
    const bucket = this.env.TASK_CACHE;
    if (!bucket) return Promise.resolve(new Response("Task cache not configured on this host", { status: 404 }));
    const { write, reads = [] } = this.ctx.props;
    return taskCacheRequest(request, new URL(request.url).pathname, namespacedStore({
      get: async name => { const object = await bucket.get(name); return object ? new Uint8Array(await object.arrayBuffer()) : undefined; },
      put: async (name, bytes) => { await bucket.put(name, bytes); },
    }, write, reads), write !== undefined);
  }
}

/** HTTPS to Cloudflare from a command the host gave a deploy credential: back to its
 * Container's DeploymentProxy, which alone holds that credential. */
export class DeployOutbound extends WorkerEntrypoint<unknown, { readonly workspaceId: string; readonly capability: string }> {
  override fetch(request: Request): Promise<Response> {
    const namespace = (this.ctx.exports as unknown as { WorkspaceContainer: DurableObjectNamespace<WorkspaceContainer> }).WorkspaceContainer;
    return namespace.get(namespace.idFromString(this.ctx.props.workspaceId)).deploymentFetch(request, this.ctx.props.capability);
  }
}

/** HTTPS to a host a workflow secret is for: back to its Container's SecretProxy. */
export class SecretOutbound extends WorkerEntrypoint<unknown, { readonly workspaceId: string; readonly capability: string }> {
  override fetch(request: Request): Promise<Response> {
    const namespace = (this.ctx.exports as unknown as { WorkspaceContainer: DurableObjectNamespace<WorkspaceContainer> }).WorkspaceContainer;
    return namespace.get(namespace.idFromString(this.ctx.props.workspaceId)).secretFetch(request, this.ctx.props.capability);
  }
}

/** The interception CA, trusted by Node (NODE_EXTRA_CA_CERTS), the system store (curl, git)
 * and dockerd's registry client. The runtime mints it per start, so it is checked again
 * before every command that has HTTPS intercepted, and installed when it changed. */
const interceptionCa = "/etc/cloudflare/certs/cloudflare-containers-ca.crt";
const trustedCa = "/usr/local/share/ca-certificates/cloudflare-containers-ca.crt";
const trustInterceptionCa = "test -s " + interceptionCa + " && " +
  "mkdir -p /etc/docker/certs.d/registry.cloudflare.com && " +
  "cp " + interceptionCa + " /etc/docker/certs.d/registry.cloudflare.com/ca.crt && " +
  "if ! cmp -s " + interceptionCa + " " + trustedCa + "; then cp " + interceptionCa + " " + trustedCa + " && update-ca-certificates >/dev/null; fi";

/** The Cloudflare credentials a host hands a command: a deploy ref's API token
 * (deploy-credentials.ts) and an image build's registry push login. */
const deployCredentialNames = ["CLOUDFLARE_API_TOKEN", "EFFECT_CI_REGISTRY_USER", "EFFECT_CI_REGISTRY_PASSWORD"] as const;

export class WorkspaceContainer extends Base {
  /** A launched check's result, to its run (check-launch.ts). */
  protected override async notifyRun(instance: string, type: string, payload: unknown): Promise<void> {
    const workflow = (this.ctx.exports as unknown as { EffectCIWorkflow: Workflow }).EffectCIWorkflow;
    await (await workflow.get(instance)).sendEvent({ type, payload });
  }

  protected override runOver(instance: string): Promise<boolean> {
    return runEnded((this.ctx.exports as unknown as { EffectCIWorkflow: Parameters<typeof runEnded>[0] }).EffectCIWorkflow, instance);
  }

  /** How the host builds a run's branch supersession; standalone-worker.ts sets it, as its Workflow does. */
  static supersedeWith: ((environment: unknown, context: { readonly exports: unknown; readonly parameters: never }, calls?: SpanLog) =>
    Promise<SupersedeOptions | undefined>) | undefined;

  protected override async checkSupersede(context: unknown, calls?: SpanLog) {
    return WorkspaceContainer.supersedeWith?.(this.env, { exports: this.ctx.exports, parameters: context as never }, calls);
  }

  /** What `supersedeWith` will read of a commit (standalone-worker.ts). */
  static prepareWith: ((environment: unknown, repository: string, revision: string) => Promise<void>) | undefined;

  protected override async prepareQuestions(repository: string, revision: string) {
    await WorkspaceContainer.prepareWith?.(this.env, repository, revision);
  }

  /** The running command's Cloudflare credentials, held here: its process gets placeholders. */
  private deployment: { readonly capability: string; readonly proxy: DeploymentProxy } | undefined;

  /** The running command's withheld workflow secrets: its process gets placeholders. */
  private secrets: { readonly capability: string; readonly proxy: SecretProxy } | undefined;

  /** A command without the secret still reaches the host, unchanged: no placeholder is filled. */
  async secretFetch(request: Request, capability: string): Promise<Response> {
    if (!this.secrets) {
      // A deploy or a new secret restarts this Object while the command runs on in its Container.
      const granted = await this.ctx.storage.get<{ readonly capability: string; readonly names: ReadonlyArray<string> }>(grantKey);
      if (granted) this.secrets ??= { capability: granted.capability, proxy: new SecretProxy(this.listedSecrets().filter(({ name }) => granted.names.includes(name))) };
    }
    const active = this.secrets;
    return (active && capability === active.capability ? active.proxy : new SecretProxy([])).fetch(request);
  }

  protected override outboundNotes(exitCode: number): ReadonlyArray<string> { return this.secrets?.proxy.notes(exitCode !== 0) ?? []; }

  /** The operator's secrets that go only to their hosts. */
  private listedSecrets() {
    const values = hostSecrets(this.env);
    return Object.entries(secretHosts(this.env)).flatMap(([name, hosts]) => values[name] ? [{ name, value: values[name]!, hosts }] : []);
  }

  async deploymentFetch(request: Request, capability: string): Promise<Response> {
    const active = this.deployment;
    return active && capability === active.capability ? active.proxy.fetch(request)
      : new Response("Deployment proxy inactive", { status: 403 });
  }

  /** Up to 20 first parents of `revision`, nearest first, read from Artifacts (a checkout's baseline). */
  protected override async *checkoutAncestors(repository: string, revision: string): AsyncGenerator<string> {
    const environment = this.env as ArtifactsEnvironment;
    const repo = artifactsRepoName(environment, repository);
    if (!repo || !environment.ARTIFACTS || !/^[0-9a-f]{40}$/.test(revision)) return;
    using artifacts = await environment.ARTIFACTS.get(repo);
    yield* firstParents(artifacts, revision);
  }

  protected override secretValues(): ReadonlyArray<string> {
    const environment = this.env as HostSecretsEnvironment;
    // Also as an address writes it.
    return [...Object.values(hostSecrets(environment)).flatMap(writtenForms),
      ...(environment.EFFECT_CI_OUTBOUND_CREDENTIAL ? [environment.EFFECT_CI_OUTBOUND_CREDENTIAL] : [])];
  }
  protected override async configureOutbound(environment?: Record<string, string>): Promise<Record<string, string> | void> {
    await super.configureOutbound(environment);
    const exports = this.ctx.exports as unknown as Record<"CredentialOutbound" | "TaskCacheOutbound" | "DeployOutbound" | "SecretOutbound", (options?: object) => Fetcher>;
    await this.ctx.container!.interceptOutboundHttp("credential.ci", exports.CredentialOutbound({}));
    // Reads for every command; stores only when the host's environment for this one says so.
    if ((this.env as HostSecretsEnvironment).TASK_CACHE) await this.ctx.container!.interceptOutboundHttp("cache.ci",
      exports.TaskCacheOutbound({ props: {
        ...(environment?.VP_REMOTE_CACHE === "read-write" && environment.EFFECT_CI_CACHE_WRITE ? { write: environment.EFFECT_CI_CACHE_WRITE } : {}),
        reads: environment?.EFFECT_CI_CACHE_READS?.split(" ").filter(Boolean) ?? [] } }));
    const deploy = (await this.withheldDeployCredentials(environment, exports.DeployOutbound!)) ?? environment;
    const secrets = (await this.withheldSecrets(deploy, exports.SecretOutbound!)) ?? deploy;
    return secrets === environment ? undefined : secrets;
  }

  private async trustInterceptionCa(): Promise<void> {
    // As root, after registering (the CA exists once HTTPS is intercepted), before the command.
    const trust = await this.ctx.container!.exec(["sh", "-ec", trustInterceptionCa]);
    if ((await trust.output()).exitCode !== 0) throw new Error("Could not trust the host's outbound HTTPS certificate");
  }

  /** Workflow secrets the operator listed hosts for never enter the Container: every command
   * reaches those hosts through the host, and one given a secret runs with its placeholder,
   * which the host fills in on requests to that secret's hosts only. */
  private async withheldSecrets(environment: Record<string, string> | undefined,
    outbound: (options?: object) => Fetcher): Promise<Record<string, string> | void> {
    this.secrets = undefined;
    const listed = this.listedSecrets(), hosts = [...new Set(listed.flatMap(({ hosts }) => hosts))];
    // By name, whatever it was handed: this command's process never gets the value.
    const withheld = listed.filter(({ name }) => environment?.[name]);
    const capability = crypto.randomUUID();
    if (withheld.length) await this.ctx.storage.put(grantKey, { capability, names: withheld.map(({ name }) => name) });
    else if (await this.ctx.storage.get(grantKey)) await this.ctx.storage.delete(grantKey);
    if (!hosts.length) return;
    for (const host of hosts)
      await this.ctx.container!.interceptOutboundHttps(host, outbound({ props: { workspaceId: this.ctx.id.toString(), capability } }));
    await this.trustInterceptionCa();
    if (withheld.length) this.secrets = { capability, proxy: new SecretProxy(withheld) };
    return { ...environment, ...Object.fromEntries(withheld.map(secret => [secret.name, secretPlaceholder(secret.name)])),
      NODE_EXTRA_CA_CERTS: interceptionCa };
  }

  /** A command the host gives Cloudflare credentials runs with placeholders: its HTTPS to
   * api.cloudflare.com and registry.cloudflare.com comes back here, where the real ones are
   * added. No process, file or snapshot in the Container ever holds them. */
  private async withheldDeployCredentials(environment: Record<string, string> | undefined,
    outbound: (options?: object) => Fetcher): Promise<Record<string, string> | void> {
    this.deployment = undefined;
    const token = environment?.CLOUDFLARE_API_TOKEN;
    const registry = environment?.EFFECT_CI_REGISTRY_USER && environment.EFFECT_CI_REGISTRY_PASSWORD
      ? { username: environment.EFFECT_CI_REGISTRY_USER, password: environment.EFFECT_CI_REGISTRY_PASSWORD } : undefined;
    const account = environment?.CLOUDFLARE_ACCOUNT_ID ?? (this.env as HostSecretsEnvironment).EFFECT_CI_DEPLOY_ACCOUNT_ID;
    if ((!token && !registry) || token === deploymentToken) return;
    if (!account) throw new Error("A Cloudflare credential needs the host's EFFECT_CI_DEPLOY_ACCOUNT_ID");
    const capability = crypto.randomUUID();
    for (const host of ["api.cloudflare.com", "registry.cloudflare.com"])
      await this.ctx.container!.interceptOutboundHttps(host, outbound({ props: { workspaceId: this.ctx.id.toString(), capability } }));
    await this.trustInterceptionCa();
    this.deployment = { capability, proxy: new DeploymentProxy(account, token ?? "", undefined, registry,
      { host: (this.env as HostSecretsEnvironment).EFFECT_CI_HOST_NAME, time: (name, work) => this.timed(name, work) }) };
    const placeholders = Object.fromEntries(deployCredentialNames.filter(name => environment![name]).map(name => [name, deploymentToken]));
    return { ...environment, ...placeholders, NODE_EXTRA_CA_CERTS: interceptionCa };
  }
}
