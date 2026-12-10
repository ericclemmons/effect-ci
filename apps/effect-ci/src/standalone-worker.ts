import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { operatorRemote } from "./remote-identity.ts";
import { gitEndpoint, isGitRoute } from "./git-endpoint.ts";
import type { OidcEnvironment } from "./oidc-repositories.ts";
import * as GitHubCloudflare from "@effect-ci/github-cloudflare";
import { imageBuildProgram, imageBuilderContainerOptions, selfHostContainerOptions, standaloneProgram } from "./standalone-program.ts";
import { projectCapabilities, projectSelection } from "./project-runner.ts";
import { artifactsCapability, artifactsCheckout, artifactsRepoName, artifactsTree, dispatchArtifactsPush, landPendingMerge, passedRunKey, startArtifactsRun, type ArtifactsEnvironment, type RunIndex } from "./artifacts-push.ts";
// Mirrors host-profile.ts (a build-time module `cf dev` cannot load in the Worker).
const instanceTypes = ["lite", "standard-1", "standard-2", "standard-3", "standard-4"] as const;
type InstanceType = (typeof instanceTypes)[number];
import { deployCredentialsEnabled, mintRunToken, revokeRunCredentials, runEnvironment, type DeployCredentialsEnvironment } from "./deploy-credentials.ts";

import { issueHostReceipts, issueReceipt, trustedEvidence, type ReceiptEnvironment } from "./check-receipts.ts";
import { hostHome } from "./host-home.ts";

import { hostSecrets } from "./host-secrets.ts";
import { builtImageRef, deleteImage, inRequiredImage, prepareImage, pushedImage, registry, registryCredential, staleImages,
  type ImageHost, type RequiredImage } from "./host-images.ts";

export { GitCheckoutOutbound } from "@effect-ci/github-cloudflare";
export { WorkspaceContainer, CredentialOutbound } from "./host-secrets.ts";
import type { WorkspaceContainer } from "./host-secrets.ts";
export { CheckReceipts } from "./check-receipts-store.ts";
import type { CheckReceipts } from "./check-receipts-store.ts";

// Artifacts-only self-host. No GitHub App, OIDC enrollment, Slack or demo
// Worker. Cloudflare Access on the whole Worker is the operator boundary.
const ci = GitHubCloudflare.worker({
  // The whole project workflow is discoverable inside the workspace. Do not
  // advertise a guessed fixed target list before reading an authored workflow.
  remoteTargetDiscovery: "project",
  remoteResult: true,
  remoteAuthentication: ["api-token", "cloudflare-access-identity"],
});

type Environment = GitHubCloudflare.WorkerEnvironment & OidcEnvironment & ArtifactsEnvironment & ReceiptEnvironment & DeployCredentialsEnvironment & {
  readonly EFFECT_CI_INSTANCE_TYPE?: string;
  /** "workspace" (a BYO named image) or the Cloudflare-managed image. */
  readonly EFFECT_CI_WORKSPACE_IMAGE?: string;
  /** Images built from the project's CI.image Dockerfiles, comma-separated. */
  readonly EFFECT_CI_IMAGES?: string;
  /** This host's name: its registry repository for images runs build is `<name>-ci-images`. */
  readonly EFFECT_CI_HOST_NAME?: string;
  /** The published effect-ci CLI version runs install in the workspace. */
  readonly EFFECT_CI_CLI_VERSION?: string;
  /** Testing only: an npm spec (a tarball URL) the project workflow runs instead. */
  readonly EFFECT_CI_CLI_PACKAGE?: string;
};

/** Images runs built (CI.image) are recorded beside the receipts too. */
const imageStore = (exports: unknown) =>
  (exports as { CheckReceipts: DurableObjectNamespace<CheckReceipts> }).CheckReceipts.getByName("receipts-v1");

/** The run index lives beside the receipts, in the same Durable Object. */
const runIndex = (exports: unknown): RunIndex =>
  (exports as { CheckReceipts: DurableObjectNamespace }).CheckReceipts.getByName("receipts-v1") as unknown as RunIndex;

const effectCIWorkflow = (context: { readonly exports: unknown }) =>
  (context.exports as { EffectCIWorkflow: Workflow<GitHubCloudflare.WorkflowParameters> }).EffectCIWorkflow;

/** Access authenticated this invocation (browser login or service token) for an
 * Access application covering this Worker. `EFFECT_CI_ACCESS_AUD`, when set,
 * pins that application. */
export const accessAuthenticated = (context: ExecutionContext, environment: OidcEnvironment): boolean =>
  context.access !== undefined && (!environment.EFFECT_CI_ACCESS_AUD || context.access.aud === environment.EFFECT_CI_ACCESS_AUD);

export default {
  /** Every response says how long the Worker spent on it (Server-Timing), beside
   * any step breakdown the route added, so a client can tell host time from network. */
  async fetch(request: Request, environment: Environment, context: ExecutionContext) {
    const started = performance.now();
    const response = await route(request, environment, context);
    const total = `worker;dur=${Math.round(performance.now() - started)}`;
    const headers = new Headers(response.headers);
    headers.set("server-timing", [response.headers.get("server-timing"), total].filter(Boolean).join(", "));
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
  },
};

async function route(request: Request, environment: Environment, context: ExecutionContext): Promise<Response> {
  {
    // Fail closed: without Access in front (or an explicitly configured API
    // token), this host serves nothing, rather than an open CI endpoint.
    const access = accessAuthenticated(context, environment);
    if (!access && !environment.EFFECT_CI_API_TOKEN)
      return new Response("Cloudflare Access is required. Run the deploy script, which protects this Worker.", { status: 401 });
    const path = new URL(request.url).pathname;
    const verify = async () => access;
    const forward = async (verified: Request, auth: OidcEnvironment) =>
      projectCapabilities(verified, await ci.fetch(verified, { ...environment, ...auth }, context), artifactsCapability(environment));
    if (path === "/capabilities" || path === "/runs" || path.startsWith("/runs/")) return operatorRemote(request, environment, forward, verify);
    // Agents (Access service token or `effect-ci login`) submit evidence; the host signs.
    if (path === "/receipts" && access) return issueReceipt(request, environment, context.exports, context.access);
    // The images runs built (CI.image), with when a run last used each.
    if (path === "/images" && access && request.method === "GET") return Response.json(await imageStore(context.exports).builtImages());
    if (path === "/artifacts/runs") return operatorRemote(request, environment, async (verified, auth) =>
      startArtifactsRun(verified, auth.EFFECT_CI_API_TOKEN ?? environment.EFFECT_CI_API_TOKEN, environment, effectCIWorkflow(context), runIndex(context.exports)), verify);
    // The host is the Git remote (git-endpoint.ts): Access, or the configured API token.
    if (isGitRoute(path)) {
      const token = environment.EFFECT_CI_API_TOKEN;
      if (!access && !(token && request.headers.get("authorization") === `Bearer ${token}`))
        return new Response("Sign in: Cloudflare Access (service token headers) or the host API token\n", { status: 401, headers: { "www-authenticate": 'Basic realm="effect-ci"' } });
      if (!environment.ARTIFACTS || !environment.EFFECT_CI_ARTIFACTS_NAMESPACE) return new Response("This host has no Artifacts namespace\n", { status: 404 });
      const origin = new URL(request.url).origin;
      return gitEndpoint(request, {
        environment: environment as Environment & { ARTIFACTS: Artifacts },
        workflow: effectCIWorkflow(context),
        index: runIndex(context.exports),
        runUrl: id => `${origin}/runs/${id}`,
        events: (id, cursor) => {
          // The host's own event stream, under a one-request API token (as operatorRemote does).
          const internal = crypto.randomUUID();
          const target = new URL(`/runs/${id}/events`, origin);
          if (cursor !== undefined) target.searchParams.set("cursor", String(cursor));
          return ci.fetch(new Request(target, { headers: { authorization: `Bearer ${internal}` } }), { ...environment, EFFECT_CI_API_TOKEN: internal }, context);
        },
      });
    }
    // The signed-in landing page: Access, or the configured API token.
    if (path === "/" && request.method === "GET") {
      const token = environment.EFFECT_CI_API_TOKEN;
      if (!access && !(token && request.headers.get("authorization") === `Bearer ${token}`))
        return new Response("Unauthorized", { status: 401 });
      return hostHome(request, environment.EFFECT_CI_CLI_VERSION);
    }
    return new Response("Not found", { status: 404 });
  }
}

/** Started by the Workflow event subscription for every push to the host's
 * namespace. Starts the pushed commit's run under its deterministic ID, so a run
 * `effect-ci push` already started is not started again. */
export class ArtifactsPushWorkflow extends WorkflowEntrypoint<Environment, unknown> {
  override async run(event: Readonly<WorkflowEvent<unknown>>, step: WorkflowStep) {
    return step.do("start run", async () => {
      const result = await dispatchArtifactsPush(event.payload, this.env, effectCIWorkflow(this.ctx), runIndex(this.ctx.exports));
      console.info("[artifacts-push]", result);
      return result;
    });
  }
}

const instance = (environment: Environment): InstanceType =>
  instanceTypes.includes(environment.EFFECT_CI_INSTANCE_TYPE as InstanceType)
    ? environment.EFFECT_CI_INSTANCE_TYPE as InstanceType : "standard-4";

/** The image build a run asked for (`build`, set only by the host, below). */
const buildRequest = (parameters: GitHubCloudflare.WorkflowParameters): RequiredImage | undefined => {
  const image = GitHubCloudflare.runBuild(parameters);
  const path = (parameters as { readonly build?: { readonly path?: unknown } }).build?.path;
  return image && typeof path === "string" && /^[A-Za-z0-9_@./-]{1,300}$/.test(path) &&
    path.split("/").every(part => part !== "" && part !== "." && part !== "..") ? { image, path } : undefined;
};

const RunWorkflow = GitHubCloudflare.workflowEntrypoint(
  (environment, parameters, exports, instanceId) => {
    const build = buildRequest(parameters);
    if (build) return imageBuildProgram(build);
    const root =
      (environment as unknown as { EFFECT_CI_PROJECT_ROOT?: string }).EFFECT_CI_PROJECT_ROOT ?? ".";
    const targets = parameters.trigger === "remote"
      ? parameters.targets ?? (parameters.target ? [parameters.target] : []) : [];
    const project = projectSelection(parameters);
    const remote = parameters.trigger === "remote" ? parameters : undefined;
    return standaloneProgram(project?.root ?? root, targets, project?.workflow, remote?.verbose, remote?.force,
      () => trustedEvidence(environment as unknown as ReceiptEnvironment, exports, parameters),
      // The run's own passing checks become receipts: the next run of the same files replays them.
      lines => issueHostReceipts(environment as unknown as ReceiptEnvironment, exports, parameters, instanceId, lines)
        .then(signed => console.info("[host-receipts]", { instanceId, signed }))).workflow;
  },
  {
    remoteGitHubCheckout: true,
    remoteCheckout: (environment, parameters) => artifactsCheckout(environment as unknown as ArtifactsEnvironment, parameters),
    slackLayout: "status-thread",
    slackCommandOutput: "failed",
    // The default image, or the CI.image a workflow asked for on its rerun: the
    // name a host deploy bound, or the digest this host built in a run. An image
    // build runs in the default image plus Docker Engine.
    container: (environment, parameters) => {
      const host = environment as unknown as Environment;
      return {
        ...(GitHubCloudflare.runBuild(parameters) ? imageBuilderContainerOptions(host.EFFECT_CI_WORKSPACE_IMAGE || undefined)
          : selfHostContainerOptions(builtImageRef((parameters as { imageRef?: unknown }).imageRef, host.EFFECT_CI_DEPLOY_ACCOUNT_ID) ??
            GitHubCloudflare.runImage(parameters) ?? (host.EFFECT_CI_WORKSPACE_IMAGE || undefined),
            host.EFFECT_CI_CLI_VERSION || undefined)),
        instance: instance(host),
      };
    },
    // Only the project workflow's command sees the push event, the operator's
    // `EFFECT_CI_SECRET_*` secrets (host-secrets.ts) and, on a deploy ref with an
    // issuer configured, a short-lived Cloudflare deploy token.
    // EFFECT_CI_IMAGE tells CI.image which host image this run is in.
    // An image build's push step alone gets a 15-minute registry push credential.
    commandEnvironment: async (environment, parameters, run) => GitHubCloudflare.runBuild(parameters) && run.stepId === `push ${GitHubCloudflare.runBuild(parameters)}`
      ? registryPushEnvironment(environment as unknown as Environment, run.instanceId)
      : run.stepId === "project workflow"
      ? { ...hostSecrets(environment), ...await runEnvironment(environment as unknown as Environment,
          { instanceId: run.instanceId, ...(parameters.ref ? { ref: parameters.ref } : {}) }),
        EFFECT_CI_IMAGE: GitHubCloudflare.runImage(parameters) ?? "default",
        ...((environment as unknown as Environment).EFFECT_CI_CLI_PACKAGE ? { EFFECT_CI_CLI_PACKAGE: (environment as unknown as Environment).EFFECT_CI_CLI_PACKAGE! } : {}) }
      : {},
  },
);

/** Workflow step names are global to an instance; a rerun's names must not replay the first try's. */
const prefixedSteps = (step: WorkflowStep, prefix: string): WorkflowStep => {
  // WorkflowStep is an RPC stub: call its methods directly, never via .call/.apply.
  const steps = step as unknown as Record<"do" | "sleep" | "sleepUntil" | "waitForEvent", (name: string, ...rest: unknown[]) => unknown>;
  return {
    do: (name: string, ...rest: unknown[]) => steps.do(`${prefix}${name}`, ...rest),
    sleep: (name: string, ...rest: unknown[]) => steps.sleep(`${prefix}${name}`, ...rest),
    sleepUntil: (name: string, ...rest: unknown[]) => steps.sleepUntil(`${prefix}${name}`, ...rest),
    waitForEvent: (name: string, ...rest: unknown[]) => steps.waitForEvent(`${prefix}${name}`, ...rest),
  } as unknown as WorkflowStep;
};

const hostRegistry = (environment: Environment) =>
  registry(environment.EFFECT_CI_DEPLOY_ACCOUNT_ID!, environment.EFFECT_CI_HOST_NAME || environment.EFFECT_CI_ARTIFACTS_NAMESPACE || "effect-ci");
/** The images API needs Workers Containers Write; the token is the run's, revoked when it ends. */
const imageToken = (environment: Environment, instanceId: string) => mintRunToken(environment, instanceId, ["Workers Containers Write"]);

/** The push step's environment: where to push, and a login that expires on its own. */
const registryPushEnvironment = async (environment: Environment, instanceId: string): Promise<Record<string, string>> => {
  const target = hostRegistry(environment);
  const credential = await registryCredential(target, await imageToken(environment, instanceId), ["push", "pull"]);
  return { EFFECT_CI_REGISTRY_USER: credential.username, EFFECT_CI_REGISTRY_PASSWORD: credential.password,
    EFFECT_CI_REGISTRY_REPOSITORY: `${target.host}/${target.repository}` };
};

/** The images this host can run in, and how a run builds one it lacks (host-images.ts). */
const imageHost = (environment: Environment, exports: unknown, instanceId: string,
  build: (required: RequiredImage) => Promise<void>): ImageHost => {
  const store = imageStore(exports);
  const deployed = async (image: string) => (environment.EFFECT_CI_IMAGES ?? "").split(",").includes(image) ||
    // The Durable Object runs the newest deploy, so it sees an image this Worker's environment predates.
    await (environment as unknown as { WorkspaceContainer: DurableObjectNamespace<WorkspaceContainer> }).WorkspaceContainer
      .getByName("image-probe").getImageIdentity({ image }) !== undefined;
  return {
    current: parameters => GitHubCloudflare.runImage(parameters as GitHubCloudflare.WorkflowParameters),
    resolve: async image => await deployed(image) ? image : await store.useImage(image, Date.now()),
    // Building needs the token issuer: the run's own short-lived Containers token.
    builder: deployCredentialsEnabled(environment) ? {
      build,
      publish: async image => {
        const target = hostRegistry(environment);
        const token = await imageToken(environment, instanceId);
        const ref = await pushedImage(target, image, await registryCredential(target, token, ["pull"]));
        await prepareImage(target, ref, token);
        await store.recordImage(image, ref, Date.now());
        return ref;
      },
      prune: async keep => {
        const stale = staleImages(await store.builtImages(), keep, Date.now());
        if (!stale.length) return [];
        const credential = await registryCredential(hostRegistry(environment), await imageToken(environment, instanceId), ["push", "pull"]);
        for (const image of stale) {
          await deleteImage(image.ref, credential);
          await store.forgetImage(image.name);
        }
        return stale.map(image => image.name);
      },
    } : undefined,
  };
};

/** The run, then revocation of any deploy token it minted, whatever the outcome. */
export class EffectCIWorkflow extends RunWorkflow {
  override async run(event: Readonly<WorkflowEvent<GitHubCloudflare.WorkflowParameters>>, step: WorkflowStep) {
    try {
      // The project's workflow may ask for its own image (CI.image), like `runs-on`:
      // it runs once more, from a fresh checkout and with its own step names, in that image.
      // A host that lacks the image builds it first, in steps of this run.
      const environment = this.env as unknown as Environment;
      const build = async (required: RequiredImage) => {
        await super.run({ ...event, payload: { ...event.payload, build: required } as unknown as GitHubCloudflare.WorkflowParameters },
          prefixedSteps(step, `build ${required.image}:`));
      };
      const root = projectSelection(event.payload)?.root ?? environment.EFFECT_CI_PROJECT_ROOT ?? ".";
      const result = await inRequiredImage(imageHost(environment, this.ctx.exports, event.instanceId, build), event, step, root,
        (event, image) => super.run(event as Readonly<WorkflowEvent<GitHubCloudflare.WorkflowParameters>>, image ? prefixedSteps(step, `${image}:`) : step));
      // A failed run throws above, so only passing runs are indexed by tree.
      await step.do("record passing tree", () => recordPassingTree(this.env as unknown as Environment, this.ctx.exports, event));
      // A plain git push the host took back off the default branch lands now that it passed.
      const repo = artifactsRepoName(environment, event.payload.repository);
      if (repo) await step.do("land pending merge", () => landPendingMerge(environment, runIndex(this.ctx.exports), repo, event.payload.revision));
      return result;
    }
    finally {
      const environment = this.env as unknown as Environment;
      if (deployCredentialsEnabled(environment))
        await step.do("revoke deploy credentials", { retries: { limit: 5, delay: "5 seconds", backoff: "exponential" } },
          () => revokeRunCredentials(environment, event.instanceId));
    }
  }
}

/** Index a passing push run by its tree, so a later commit with the same files
 * (a merge, rebase or squash of this branch) is answered without running again. */
const recordPassingTree = async (environment: Environment, exports: unknown,
  event: Readonly<WorkflowEvent<GitHubCloudflare.WorkflowParameters>>): Promise<string | null> => {
  const parameters = event.payload;
  // Only whole-project push runs: a run of chosen targets or forced checks does not vouch for the tree.
  if (parameters.trigger !== "remote" || parameters.targets?.length || parameters.target || parameters.force) return null;
  const repo = artifactsRepoName(environment, parameters.repository);
  if (!repo || !environment.ARTIFACTS) return null;
  const tree = await artifactsTree(environment.ARTIFACTS, repo, parameters.revision);
  if (!tree) return null;
  await runIndex(exports).recordPassed(repo, passedRunKey(environment, tree, parameters.ref ?? ""), event.instanceId);
  return tree;
};
