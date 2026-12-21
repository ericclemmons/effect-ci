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
import type { CheckLaunch, SupersedeOptions } from "@effect-ci/cloudflare";
import type { StepTime } from "@effect-ci/cloudflare/stall";
import type { Host } from "./host-object.ts";
import { credentialRequest } from "@effect-ci/cloudflare/credential-proxy";
import { namespacedStore, taskCacheRequest } from "./task-cache.ts";
import { artifactsRepoName, type ArtifactsEnvironment } from "./artifacts-push.ts";
import { DeploymentProxy, deploymentToken } from "./deployment-proxy.ts";
import { SecretProxy, secretHosts, secretPlaceholder } from "./secret-proxy.ts";

const prefix = "EFFECT_CI_SECRET_";

export interface HostSecretsEnvironment {
  readonly EFFECT_CI_OUTBOUND_CREDENTIAL?: string; readonly TASK_CACHE?: R2Bucket; readonly EFFECT_CI_DEPLOY_ACCOUNT_ID?: string;
}

/** `{ NAME: value }` for every `EFFECT_CI_SECRET_NAME` Worker secret. `EFFECT_CI_SECRET_HOSTS_NAME`
 * lists a secret's hosts (secret-proxy.ts); it is not a secret itself. */
export const hostSecrets = (environment: object): Record<string, string> =>
  Object.fromEntries(Object.entries(environment).flatMap(([key, value]) => {
    const name = key.slice(prefix.length);
    return key.startsWith(prefix) && !name.startsWith("HOSTS_") && /^[A-Z_][A-Z0-9_]*$/.test(name) && typeof value === "string" && value
      ? [[name, value]] : [];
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

/** The files a locked install reads at the repository root, by Git blob hash. */
const installInputs = new Set(["package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", "package-lock.json", "npm-shrinkwrap.json",
  "yarn.lock", "bun.lock", "bun.lockb", ".npmrc"]);

/** The host's cache.ci capability: Vite+'s remote task cache over the TASK_CACHE bucket, one
 * prefix per reuse namespace (standalone-worker.ts reuseNamespaces). `write` and `reads` are the
 * host's per-command grant (WorkspaceContainer.configureOutbound): a run stores into its own
 * branch's namespace and reads its own, then the default branch's. */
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

  /** How the host builds a run's branch supersession; standalone-worker.ts sets it, as its Workflow does. */
  static supersedeWith: ((environment: unknown, context: { readonly exports: unknown; readonly parameters: never }) =>
    Promise<SupersedeOptions | undefined>) | undefined;

  protected override async checkSupersede(context: unknown) {
    return WorkspaceContainer.supersedeWith?.(this.env, { exports: this.ctx.exports, parameters: context as never });
  }

  /** Where this command's times are kept (host-object.ts): its repository's, by step. */
  private stepTiming(launch: CheckLaunch) {
    const repository = (launch.timing?.context as { readonly repository?: unknown } | null | undefined)?.repository;
    const repo = typeof repository === "string" ? artifactsRepoName(this.env as ArtifactsEnvironment, repository) : undefined;
    return repo && { host: (this.ctx.exports as unknown as { Host: DurableObjectNamespace<Host> }).Host.getByName("host"), repo,
      key: JSON.stringify([launch.stepId, launch.timing!.sequence]) };
  }
  protected override async stepTimes(launch: CheckLaunch): Promise<ReadonlyArray<StepTime>> {
    const timing = this.stepTiming(launch);
    return timing ? await timing.host.stepTimes(timing.repo, timing.key) : [];
  }
  protected override async recordStepTime(launch: CheckLaunch, time: StepTime): Promise<void> {
    const timing = this.stepTiming(launch);
    if (timing) await timing.host.addStepTime(timing.repo, timing.key, time);
  }

  /** The running command's Cloudflare credentials, held here: its process gets placeholders. */
  private deployment: { readonly capability: string; readonly proxy: DeploymentProxy } | undefined;

  /** The running command's withheld workflow secrets: its process gets placeholders. */
  private secrets: { readonly capability: string; readonly proxy: SecretProxy } | undefined;

  /** A command without the secret still reaches the host, unchanged: no placeholder is filled. */
  async secretFetch(request: Request, capability: string): Promise<Response> {
    const active = this.secrets;
    return (active && capability === active.capability ? active.proxy : new SecretProxy([])).fetch(request);
  }

  async deploymentFetch(request: Request, capability: string): Promise<Response> {
    const active = this.deployment;
    return active && capability === active.capability ? active.proxy.fetch(request)
      : new Response("Deployment proxy inactive", { status: 403 });
  }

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

  /** Up to 20 first parents of `revision`, nearest first, read from Artifacts (a checkout's baseline). */
  protected override async checkoutAncestors(repository: string, revision: string): Promise<ReadonlyArray<string>> {
    const environment = this.env as ArtifactsEnvironment;
    const repo = artifactsRepoName(environment, repository);
    if (!repo || !environment.ARTIFACTS || !/^[0-9a-f]{40}$/.test(revision)) return [];
    using artifacts = await environment.ARTIFACTS.get(repo);
    const ancestors: string[] = [];
    for (let hash = revision; ancestors.length < 20;) {
      const parent = (await artifacts.readCommit(hash).catch(() => null))?.parents[0];
      if (!parent) break;
      ancestors.push(hash = parent);
    }
    return ancestors;
  }

  protected override secretValues(): ReadonlyArray<string> {
    const environment = this.env as HostSecretsEnvironment;
    return [...Object.values(hostSecrets(environment)),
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
    const values = hostSecrets(this.env), listed = Object.entries(secretHosts(this.env)).filter(([name]) => values[name]);
    const hosts = [...new Set(listed.flatMap(([, hosts]) => hosts))];
    if (!hosts.length) return;
    const withheld = listed.flatMap(([name, hosts]) => environment?.[name] === values[name] ? [{ name, value: values[name]!, hosts }] : []);
    const capability = crypto.randomUUID();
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
    this.deployment = { capability, proxy: new DeploymentProxy(account, token ?? "", undefined, registry) };
    const placeholders = Object.fromEntries(deployCredentialNames.filter(name => environment![name]).map(name => [name, deploymentToken]));
    return { ...environment, ...placeholders, NODE_EXTRA_CA_CERTS: interceptionCa };
  }
}
