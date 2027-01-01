import { DurableObject, WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import type * as CI from "@effect-ci/ci";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { operatorRemote, type OperatorEnvironment } from "./remote-identity.ts";
import { checkEndStep, gitEndpoint, isGitRoute, retryInternal } from "./git-endpoint.ts";
import { accessIdentity, verifyGitSignIn } from "./git-auth.ts";
import * as GitHubCloudflare from "@effect-ci/github-cloudflare";
import * as CIInternal from "@effect-ci/ci/internal";
import { checkoutDirectory, defaultRunContainers, hostSteps, imageBuildProgram, imageBuilderContainerOptions, isCheckRun, buildAndPush, managedImage, selfHostContainerOptions, answerableChecks, checkCommands, checksBeforeImage, imageAsked, standaloneProgram, type ImageAsk, replacedCommit, type AskedCommand, type Replaced, type FirstCheck, type RunPlan } from "./standalone-program.ts";
import type { CheckEnd } from "./run-events.ts";
import { askedKey, askKept, onlyCommitId, samePlan, type KeptPlan } from "./kept-plan.ts";
import { createHash } from "node:crypto";
import * as Cloudflare from "@effect-ci/cloudflare";
import { endsAfterUpdate, runAgain } from "./run-again.ts";
import { projectCapabilities, projectSelection } from "./project-runner.ts";
import { artifactsCapability, artifactsCheckout, artifactsRepoName, branchHead, pushedRuns, pushedRunsLike, dispatchArtifactsPush, runEnded, landedRun, landedRunId, landedRunKey, landPendingMerge, mayExist, artifactsRunId, queueRunId, passedInQueue, runPhase, type AheadOf, type AnsweredBy, type Answered, pushedBranch, queueRef, forcedRun, refusedByBudget, remoteRunAllowed, type ArtifactsEnvironment, type RunIndex, repositoryAt } from "./artifacts-push.ts";
// Mirrors host-profile.ts (a build-time module `cf dev` cannot load in the Worker).
const instanceTypes = ["lite", "standard-1", "standard-2", "standard-3", "standard-4"] as const;
type InstanceType = (typeof instanceTypes)[number];
import { deleteSnapshots } from "./snapshot-sweep.ts";
import { containersApiEnabled, containersToken, deployCredentialsEnabled, deployTokenFor, deployTokenKnown, revokeRunCredentials, runEnvironment, runEventName, type Minting, type DeployCredentialsEnvironment } from "./deploy-credentials.ts";

import { issueHostReceipts, reuseNamespacesOf, signsReceipts, trustedEvidence, type ReceiptEnvironment } from "./check-receipts.ts";
import { hostHome } from "./host-home.ts";
import { commitCliVersion, planEvent, workflowManifest } from "./plan-manifest.ts";
import { isAnswerRequest, isRepoBrowserRoute, isRunPageRequest, repoBrowser, runPage } from "./repo-browser.ts";
import { landingSettings, type LandingSettings } from "./landing-settings.ts";
import { checksRoute, markReplaced, markReused } from "./commit-checks.ts";
import { ingestEvent, isEventsRoute } from "./event-ingest.ts";
import * as GitHubMirror from "./github-mirror.ts";
import { githubAppOf, githubWebhookPath, readWebhook } from "./github-mirror.ts";

import { handedSecrets, hostSecrets, slackToken } from "./host-secrets.ts";
import { SshAsk, sshKey, sshOf, sshRunId, sshStep, type SshStarted } from "./ssh.ts";
import { storedSecrets } from "./stored-secrets.ts";
import { deployTokenName, grantedSecrets, grantsDeployToken, needsLanded, runSecrets } from "./secret-grants.ts";
import { builtImageRef, deleteImages, ImageAsked, inRequiredImage, prepareImage, pushedImage, registry, requiredImage, registryCredential, staleImages, writtenBuildCommand,
  type IdentifiedImage, type ImageHost } from "./host-images.ts";
import { boundImage, committedImage, imageRecordName, isImageRecordName, unreadImageName } from "./image-source.ts";
import { buildFailure } from "./check-failure.ts";
import { chooseDependencies, commitDependencyKey, contentsOf, dependencyDockerfile, dependencyKey, dependencyRunId, dependencySlot, imageFoundation, noDependencyImages, setupDependencies, tooSlow, type Dependencies, type DependencyChoice, type DependencySource } from "./dependency-image.ts";

export { GitCheckoutOutbound } from "@effect-ci/github-cloudflare";
// One per repository and branch: hands a new commit to the run in flight there (supersede by inputs).
export { GitPackStore } from "@effect-ci/cloudflare";
export { WorkspaceContainer, CredentialOutbound, TaskCacheOutbound, DeployOutbound, SecretOutbound } from "./host-secrets.ts";
import { WorkspaceContainer as HostContainer } from "./host-secrets.ts";
import type { WorkspaceContainer } from "./host-secrets.ts";
export { Host } from "./host-object.ts";
import { containerSlotEventType } from "./container-budget.ts";
export { Branch } from "./branch-object.ts";
import { armRepositorySchedule } from "./repository-schedule.ts";
import { Branch, mergeQueue, nudgeQueue, scheduleAlarm, wakeQueue } from "./branch-object.ts";
import { settleRun } from "./merge-queue.ts";
import { callLines, timedCalls, type Calls } from "./timed-calls.ts";
import type { Host } from "./host-object.ts";

// Artifacts-only self-host. No GitHub App or OIDC enrollment. Cloudflare Access on the whole Worker is the operator boundary.
const ci = GitHubCloudflare.worker({
  // The whole project workflow is discoverable inside the workspace. Do not
  // advertise a guessed fixed target list before reading an authored workflow.
  remoteTargetDiscovery: "project",
  remoteResult: true,
  remoteAuthentication: ["api-token", "cloudflare-access-identity"],
});

type Environment = GitHubCloudflare.WorkerEnvironment & OperatorEnvironment & ArtifactsEnvironment & ReceiptEnvironment & DeployCredentialsEnvironment & {
  /** Signs `POST /events/<repo>` (event-ingest.ts). Unset: the host takes no events. */
  readonly EFFECT_CI_EVENTS_SECRET?: string;
  /** The host's own GitHub App, which `ci connect github` made and wrote (github-mirror.ts). Unset: no GitHub. */
  readonly EFFECT_CI_GITHUB_APP?: string;
  readonly EFFECT_CI_INSTANCE_TYPE?: string;
  /** "workspace" (a BYO named image) or the Cloudflare-managed image. */
  readonly EFFECT_CI_WORKSPACE_IMAGE?: string;
  /** "0": neither build nor use dependency images (dependency-image.ts). */
  readonly EFFECT_CI_DEPENDENCY_IMAGES?: string;
  /** Images the host's deploy built from the project's CI.image Dockerfiles, by content (image-source.ts boundImage). */
  readonly EFFECT_CI_IMAGES?: string;
  /** This host's name: its registry repository for images runs build is `<name>-ci-images`. */
  readonly EFFECT_CI_HOST_NAME?: string;
  /** The published effect-ci CLI version runs install in the workspace. */
  readonly EFFECT_CI_CLI_VERSION?: string;
  /** Testing only: an npm spec (a tarball URL) the project workflow runs instead. */
  readonly EFFECT_CI_CLI_PACKAGE?: string;
  /** Containers one run's checks use at once. Default 20. */
  readonly EFFECT_CI_RUN_CONTAINERS?: string;
  /** Check Containers all of the host's runs use at once (container-budget.ts). Default 20. */
  readonly EFFECT_CI_MAX_CONTAINERS?: string;
  /** Vite+ task results (`<worker>-cache`, created by setup), served to runs at cache.ci. */
  readonly TASK_CACHE?: R2Bucket;
};

/** The host's Container budget: one Object for all its runs. */
const containerBudget = (exports: unknown) =>
  (exports as { readonly Host: DurableObjectNamespace<Host> }).Host.getByName("host");

/** How many of a run's checks run at once, each in its own Container. */
const runContainers = (environment: Environment) => {
  const value = Number(environment.EFFECT_CI_RUN_CONTAINERS);
  return Number.isInteger(value) && value >= 1 && value <= 100 ? value : defaultRunContainers;
};

const defaultBranches = new Map<string, Promise<string>>();
/** Whether a run is on its repository's default branch: only those write the task cache. */
/** The repository's default branch ref (`refs/heads/main`), or undefined off Artifacts. */
const defaultRef = async (environment: Environment, parameters: GitHubCloudflare.WorkflowParameters): Promise<string | undefined> => {
  const repo = artifactsRepoName(environment, parameters.repository);
  if (!repo || !environment.ARTIFACTS) return undefined;
  const name = await repositoryBranch(environment, repo).catch(() => "");
  return name ? `refs/heads/${name}` : undefined;
};
const repositoryBranch = (environment: Environment, repo: string): Promise<string> => {
  const binding = environment.ARTIFACTS!;
  let branch = defaultBranches.get(repo);
  if (!branch) {
    branch = (async () => { using artifacts = await binding.get(repo); return (await artifacts.info()).defaultBranch || "main"; })();
    branch.catch(() => defaultBranches.delete(repo));
    defaultBranches.set(repo, branch);
  }
  return branch;
};

/** Whether this run is its default branch's run of a commit the host landed there (artifacts-push.ts
 * landedRun): only that run deploys, writes the default branch's receipts. */
/** The default image, or the CI.image a workflow asked for on its rerun: the name a host deploy
 * bound, or the digest this host built in a run. An image build runs in the default image plus Docker Engine. */
const hostContainer = (environment: unknown, parameters: GitHubCloudflare.WorkflowParameters) => {
  const host = environment as Environment;
  // What the host chose for the run (imageHost), never the name its workflow asked for.
  const chosen = (value: unknown) => builtImageRef(value, host.EFFECT_CI_DEPLOY_ACCOUNT_ID) ??
    (CIInternal.isHostImageName("image", value) ? value : undefined);
  const imageRef = chosen((parameters as { imageRef?: unknown }).imageRef);
  if (GitHubCloudflare.runImage(parameters) && !imageRef) throw Error("The host chose no image for this run's CI.image");
  return {
    ...(GitHubCloudflare.runBuild(parameters) ? imageBuilderContainerOptions(host.EFFECT_CI_WORKSPACE_IMAGE || undefined)
      : selfHostContainerOptions(imageRef ?? (host.EFFECT_CI_WORKSPACE_IMAGE || undefined),
        host.EFFECT_CI_CLI_VERSION || undefined)),
    // A project's dependency image is a shortcut: a check whose Container can't start from it installs.
    ...(runDependencies(parameters)?.imageRef ? { fallbackImage: chosen(runDependencies(parameters)!.fallback) ?? managedImage } : {}),
    instance: instance(host),
  };
};

/** Set only by the host when the run starts (EffectCIWorkflow): its dependency image, or why it has none. */
const runDependencies = (parameters: GitHubCloudflare.WorkflowParameters): DependencyChoice | undefined =>
  (parameters as { readonly dependencies?: DependencyChoice }).dependencies;
/** Set only by the host, on the run that builds a repository's dependency image. */
const dependencyBuild = (parameters: GitHubCloudflare.WorkflowParameters): Dependencies | undefined =>
  GitHubCloudflare.runBuild(parameters) ? (parameters as { readonly dependencyBuild?: Dependencies }).dependencyBuild : undefined;

/** What this run's steps execute in besides their checkout, by content: its image and the CLI the
 * host installs. Set only by the host (EffectCIWorkflow). Receipts, check records and task results
 * count only for a run in the same one; without it, for none. */
const imageContents = (parameters: GitHubCloudflare.WorkflowParameters): string =>
  (parameters as { readonly imageContents?: string }).imageContents ?? `unknown ${crypto.randomUUID()}`;

/** An image is known by what went into it, so rebuilding the same one reruns nothing. The project's dependencies are
 * known by what their install depends on, whether they come from its image or from an install in the check. One the host
 * can't tell is this run's alone. Cloudflare names its own managed image and says no more about it. */
const identifyContents = async (environment: Environment, parameters: GitHubCloudflare.WorkflowParameters, instanceId: string): Promise<string> => {
  const dependencies = runDependencies(parameters);
  const image = GitHubCloudflare.runImage(parameters) ? (parameters as { readonly imageName?: string }).imageName : await hostImage(environment);
  return contentsOf([image ?? `unknown in ${instanceId}`, dependencies?.key ?? (dependencies?.imageRef ? `unknown in ${instanceId}` : null),
    selfHostContainerOptions(undefined, environment.EFFECT_CI_CLI_VERSION || undefined).setupCommand, environment.EFFECT_CI_CLI_PACKAGE ?? null], instance(environment));
};
/** The host's default image: Cloudflare's, by name, or the operator's own, by the digest its deploy bound. */
const hostImage = async (environment: Environment): Promise<string | undefined> => {
  const image = environment.EFFECT_CI_WORKSPACE_IMAGE || managedImage;
  return image === managedImage ? image : (environment as unknown as { WorkspaceContainer: DurableObjectNamespace<WorkspaceContainer> }).WorkspaceContainer
    .getByName("image-identity").getImageIdentity({ image }).catch(() => undefined);
};

const hostLandedRun = async (environment: Environment, exports: unknown, parameters: GitHubCloudflare.WorkflowParameters): Promise<boolean> => {
  // A person may get into its machine: it is never the branch's own run, whatever commit it names.
  if (sshOf(parameters)) return false;
  const main = await defaultRef(environment, parameters);
  if (parameters.trigger === "remote" && parameters.event) return false;
  return landedRun(runIndex(exports), artifactsRepoName(environment, parameters.repository), main?.replace(/^refs\/heads\//, ""),
    { ...(parameters.ref ? { ref: parameters.ref } : {}), revision: parameters.revision,
      ...(parameters.trigger === "remote" && parameters.queue ? { queue: parameters.queue } : {}) });
};

/** An event run (event-ingest.ts) of a commit the host landed on its default branch: its handler runs
 * landed code, so a step that declares CLOUDFLARE_API_TOKEN deploys. Its receipts and snapshot stay off. */
const landedEventRun = async (environment: Environment, exports: unknown, parameters: GitHubCloudflare.WorkflowParameters): Promise<boolean> => {
  if (sshOf(parameters)) return false;
  const main = await defaultRef(environment, parameters);
  const repo = artifactsRepoName(environment, parameters.repository);
  return !!main && landedRun(runIndex(exports), repo, main.replace(/^refs\/heads\//, ""), { ref: main, revision: parameters.revision });
};

/** reuseNamespacesOf for this run: the default branch from its Artifacts repository. */
export const reuseNamespaces = async (environment: Environment, exports: unknown, parameters: GitHubCloudflare.WorkflowParameters) =>
  reuseNamespacesOf(parameters, await defaultRef(environment, parameters), await hostLandedRun(environment, exports, parameters));

/** Images runs built (CI.image) are recorded beside the receipts too. */
const imageStore = (exports: unknown) =>
  (exports as { Host: DurableObjectNamespace<Host> }).Host.getByName("host");

/** The run index lives beside the receipts, in the same Durable Object. */
const runIndex = (exports: unknown): RunIndex =>
  (exports as { Host: DurableObjectNamespace }).Host.getByName("host") as unknown as RunIndex;

const effectCIWorkflow = (context: { readonly exports: unknown }) =>
  (context.exports as { EffectCIWorkflow: Workflow<GitHubCloudflare.WorkflowParameters> }).EffectCIWorkflow;

/** Access authenticated this invocation (browser login or service token) for an
 * Access application covering this Worker. `EFFECT_CI_ACCESS_AUD`, when set,
 * pins that application. */
export const accessAuthenticated = (context: ExecutionContext, environment: OperatorEnvironment): boolean =>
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

/** The snapshot ledger's alarm deletes what's due (not restored in 24 hours, or replaced), with a
 * Containers token. A host without one can't: its ledger never wakes. */
HostContainer.deleteSnapshots = async (environment, ids) => {
  const host = environment as Environment;
  if (!containersApiEnabled(host)) return undefined;
  const sweep = `snapshot-sweep-${Date.now()}`;
  try {
    return await deleteSnapshots({ accountId: host.EFFECT_CI_DEPLOY_ACCOUNT_ID!, token: await containersToken(host, sweep, async () => {}) }, ids);
  } finally {
    if (deployCredentialsEnabled(host)) await revokeRunCredentials(host, sweep);
  }
};

HostContainer.meter = (exports, usage) => containerBudget(exports).meter(usage);

/** POST /runs (artifacts-push.ts remoteRunAllowed). A body the run route can't read is its to refuse. */
const mainRunAllowed = async (request: Request, environment: Environment, context: ExecutionContext): Promise<boolean> => {
  let input: { repository?: unknown; ref?: unknown; revision?: unknown };
  try { input = await request.clone().json(); } catch { return true; }
  if (typeof input?.repository !== "string" || typeof input.revision !== "string") return true;
  return remoteRunAllowed(environment, runIndex(context.exports),
    { repository: input.repository, revision: input.revision, ...(typeof input.ref === "string" ? { ref: input.ref } : {}) });
};

/** What "Run again" needs of this host (run-again.ts). */
const againHost = (environment: Environment, context: ExecutionContext): Parameters<typeof runAgain>[1] => ({
  workflow: effectCIWorkflow(context) as unknown as Parameters<typeof runAgain>[1]["workflow"], index: runIndex(context.exports), release: environment.EFFECT_CI_CLI_VERSION,
  repository: async parameters => {
    const repo = artifactsRepoName(environment, parameters.repository), main = repo && await defaultRef(environment, parameters);
    return repo && main ? { repo, main: main.slice("refs/heads/".length) } : undefined;
  },
  landedLater: parameters => landedLater(environment, context.exports, parameters),
  refused: async () => { const { refused, lines } = await refusedByBudget(runIndex(context.exports)); return refused ? lines.join("\n") : undefined; },
  queue: (repo, branch) => mergeQueue((context.exports as unknown as { Branch: DurableObjectNamespace<Branch> }).Branch, repo, branch),
});

/** The host's Git endpoint (git-endpoint.ts), for a request whose sign-in was checked, or that the host makes itself
 * (a GitHub push it copies, github-mirror.ts). */
const hostGit = async (request: Request, environment: Environment, context: ExecutionContext, calls = new Cloudflare.SpanLog()): Promise<Response> => {
  const received = Date.now();
    if (!environment.ARTIFACTS || !environment.EFFECT_CI_ARTIFACTS_NAMESPACE) return new Response("This host has no Artifacts namespace\n", { status: 404 });
    const origin = new URL(request.url).origin;
    return gitEndpoint(request, {
      calls: { time: calls.time.bind(calls), log: (request, more) => {
        const made = { received, answered: Date.now(), calls: calls.take() };
        console.info("[phase] push calls", { request, ...more, ms: made.answered - received, calls: callLines(made.calls, received) });
        return made;
      } },
      environment: { ...environment, ARTIFACTS: timedCalls(calls, "artifacts", environment.ARTIFACTS, { get: "artifacts" }) },
      workflow: timedCalls(calls, "workflow", effectCIWorkflow(context), { get: "workflow" }),
      index: runIndex(context.exports),
      runUrl: id => `${origin}/runs/${id}`,
      waiting: async (repo, branch, id) => {
        const repository = await artifactsRemote(environment.ARTIFACTS!, repo), namespace = (context.exports as unknown as { readonly Branch: DurableObjectNamespace }).Branch;
        return repository ? Cloudflare.branchCoordinator(namespace, repository, branch).waiting(id) : [];
      },
      answered: answered(environment, context.exports, calls, work => context.waitUntil(work)),
      setupImage: repo => setupImage(environment, context.exports, repo),
      prepare: (repo, repository, landing) => Promise.all([
        calls.time("worker", "defaultRef", () => defaultRef(environment, { trigger: "remote", repository } as GitHubCloudflare.WorkflowParameters)),
        landing && calls.time("worker", "wake the queue", () => wakeQueue((context.exports as unknown as { Branch: DurableObjectNamespace<Branch> }).Branch, { repo, repository, ...landing, origin }))]),
      protects: async (repo, defaultBranch) => landingOf(environment, context.exports, repo, defaultBranch),
      queue: (repo, branch) => mergeQueue((context.exports as unknown as { Branch: DurableObjectNamespace<Branch> }).Branch, repo, branch, origin),
      events: (id, cursor) => {
        // The host's own event stream, under a one-request API token (as operatorRemote does).
        const internal = crypto.randomUUID();
        const target = new URL(`/runs/${id}/events`, origin);
        if (cursor !== undefined) target.searchParams.set("cursor", String(cursor));
        return ci.fetch(new Request(target, { headers: { authorization: `Bearer ${internal}` } }), { ...environment, EFFECT_CI_API_TOKEN: internal }, context);
      },
    });
};

/** One GitHub repository's branch (github-mirror.ts): copies its newest push, one at a time. The webhook answers GitHub at
 * once; the copy and the run it starts take as long as they take, in the alarm. */
export class GitHubPush extends DurableObject<Environment> {
  async take(push: GitHubMirror.GitHubPush, origin: string): Promise<void> {
    await this.ctx.storage.put("next", { push, origin });
    if (await this.ctx.storage.getAlarm() === null) await this.ctx.storage.setAlarm(Date.now());
  }
  override async alarm(): Promise<void> {
    const next = await this.ctx.storage.get<{ push: GitHubMirror.GitHubPush; origin: string }>("next");
    if (!next) return;
    await this.ctx.storage.delete("next");
    const app = GitHubMirror.githubAppOf(this.env.EFFECT_CI_GITHUB_APP);
    if (app) await GitHubMirror.mirrorPush(app, next.push, { origin: next.origin, host: request => hostGit(request, this.env, {
      // What the Git endpoint uses of a request's context, from this Object's own.
      waitUntil: (work: Promise<unknown>) => this.ctx.waitUntil(work), exports: this.ctx.exports, passThroughOnException: () => {}, props: {} } as unknown as ExecutionContext) });
    // A newer push came while this one ran: copy it too. An older one is in it, or was replaced on GitHub.
    if (await this.ctx.storage.get("next")) await this.ctx.storage.setAlarm(Date.now());
  }
}

async function route(request: Request, environment: Environment, context: ExecutionContext): Promise<Response> {
  {
    const path = new URL(request.url).pathname;
    const access = accessAuthenticated(context, environment);
    // The host is the Git remote (git-endpoint.ts). Access skips /git/*, so plain
    // git reaches here; the host verifies the sign-in itself (git-auth.ts).
    if (isGitRoute(path)) {
      const calls = new Cloudflare.SpanLog();
      const signIn = access ? undefined : await calls.time("worker", "verifyGitSignIn", () => verifyGitSignIn(request, environment));
      if (signIn && !signIn.ok)
        return new Response(`effect-ci: sign in to ${new URL(request.url).origin} (${signIn.reason}). Run: effect-ci login ${new URL(request.url).origin}\n`,
          { status: 401, headers: { "www-authenticate": 'Basic realm="effect-ci"' } });
      return hostGit(request, environment, context, calls);
    }
    // A push to a GitHub repository connected with `ci connect github` (github-mirror.ts). Access skips /events/*: the
    // host checks GitHub's signature, answers at once, and copies the commit in its GitHubPush Object.
    if (path === githubWebhookPath) {
      if (request.method !== "POST") return new Response("POST a GitHub webhook\n", { status: 405 });
      const result = await readWebhook(request, githubAppOf(environment.EFFECT_CI_GITHUB_APP));
      console.info("[github] webhook", result.status === "push" ? { repository: result.push.repository, ref: result.push.ref, after: result.push.after } : result);
      if (result.status !== "push") return Response.json(result, { status: result.status === "rejected" ? result.code : 202 });
      const origin = new URL(request.url).origin;
      await (context.exports as unknown as { GitHubPush: DurableObjectNamespace<GitHubPush> }).GitHubPush
        .getByName(`${result.push.repository} ${result.push.ref}`).take(result.push, origin);
      return Response.json({ status: "accepted", repository: result.push.repository, ref: result.push.ref }, { status: 202 });
    }
    if (path === "/github/install" && access) {
      const app = githubAppOf(environment.EFFECT_CI_GITHUB_APP);
      return app ? Response.redirect(`https://github.com/apps/${app.slug}/installations/new`, 302)
        : new Response("This host has no GitHub App yet. Run: ci connect github\n", { status: 404 });
    }
    // Events that are not pushes (event-ingest.ts). Access skips /events/*, as it does /git/*:
    // providers can't sign in, so the host verifies each event's signature itself.
    if (isEventsRoute(path)) {
      if (request.method !== "POST") return new Response("POST a signed event\n", { status: 405 });
      const index = runIndex(context.exports);
      const result = await ingestEvent(request, environment, effectCIWorkflow(context), (repo, branch, revision) => index.landed!(repo, branch, revision),
        eventRoutes(environment), index);
      console.info("[events]", result);
      const origin = new URL(request.url).origin;
      return Response.json(result.status === "started" ? { ...result, url: `${origin}/runs/${result.instanceId}` } : result,
        { status: result.status === "rejected" ? result.code : result.status === "started" ? 201 : 202 });
    }
    // Fail closed: without Access in front (or an explicitly configured API
    // token), this host serves nothing, rather than an open CI endpoint.
    if (!access && !environment.EFFECT_CI_API_TOKEN)
      return new Response("Cloudflare Access is required. Run the deploy script, which protects this Worker.", { status: 401 });
    const verify = async () => access;
    const forward = async (verified: Request, auth: OperatorEnvironment) => {
      // Asked only of a signed-in caller (ci.fetch refuses the rest), so neither answer reveals anything.
      const token = auth.EFFECT_CI_API_TOKEN ?? environment.EFFECT_CI_API_TOKEN;
      const [, again] = isAnswerRequest(verified, path) ? /^\/runs\/([^/]+)\/again$/.exec(path) ?? [] : [];
      if (again) return token && verified.headers.get("authorization") === `Bearer ${token}` ? runAgain(again, againHost(environment, context)) : new Response("Unauthorized", { status: 401 });
      if (path === "/runs" && verified.method === "POST" && token && verified.headers.get("authorization") === `Bearer ${token}`) {
        // A run as an Artifacts repository's default branch only for a commit the host landed there.
        if (!await mainRunAllowed(verified, environment, context))
          return new Response("A run as the default branch is only for a commit the host landed there: push it to the host instead.\n", { status: 403 });
        const { refused, lines } = await refusedByBudget(runIndex(context.exports));
        if (refused) return new Response(`${lines.join("\n")}\n`, { status: 402 });
      }
      return projectCapabilities(verified, await ci.fetch(path === "/runs" && verified.method === "POST" ? await forcedRun(verified) : verified, { ...environment, ...auth }, context), artifactsCapability(environment));
    };
    // A browser opening a run gets the run page, behind Access; clients keep reading the JSON.
    if (access && isRunPageRequest(request, path)) return runPage(environment.EFFECT_CI_ARTIFACTS_NAMESPACE ?? "", environment.EFFECT_CI_DETAILS_URL, (await accessIdentity(request, environment))?.person, environment.EFFECT_CI_CLI_VERSION);
    // An answer to a run's question. The page's buttons are for a person. `ci approve` may also pass on a person's yes with
    // an agent's token, and the record says that: only a token Access signed names somebody, never a header.
    if (isAnswerRequest(request, path)) {
      const who = await accessIdentity(request, environment), headers = new Headers(request.headers);
      // A browser says where a request comes from; no page can leave that out.
      if (!who?.person && request.headers.has("sec-fetch-site")) return new Response("Only a person who signs in to this host can answer here.\n", { status: 403 });
      headers.delete("cf-access-authenticated-user-email");
      if (who || access) headers.set("cf-access-authenticated-user-email", who?.person ?? (who ? "an agent token" : "somebody signed in through Access"));
      return operatorRemote(new Request(request, { headers }), environment, forward, async () => access || who !== undefined);
    }
    if (path === "/capabilities" || path === "/runs" || path.startsWith("/runs/")) return operatorRemote(request, environment, forward, verify);
    // The images runs built (CI.image), with when a run last used each.
    if (path === "/images" && access && request.method === "GET") return Response.json(await imageStore(context.exports).builtImages());
    // What this month's Containers cost, and the budget (spend.ts).
    if (path === "/budget" && access && request.method === "GET") return Response.json(await containerBudget(context.exports).budget());
    // The names of its secrets and the hosts each may go to (ci secrets), never a value.
    if (path === "/secrets" && access && request.method === "GET")
      return Response.json(Object.entries(storedSecrets(environment)).map(([name, { hosts }]) => ({ name, hosts })));
    // What a branch's coordinator decided, in order: which checks a new commit cancelled, kept or reused.
    if (path === "/timeline" && access && request.method === "GET") {
      const url = new URL(request.url);
      const [repo, branch] = [url.searchParams.get("repo"), url.searchParams.get("branch")];
      const repository = repo && environment.ARTIFACTS ? await artifactsRemote(environment.ARTIFACTS, repo) : undefined;
      if (!repository || !branch) return new Response("Pass ?repo=<name>&branch=<name>\n", { status: 400 });
      const namespace = (context.exports as unknown as { readonly Branch: DurableObjectNamespace }).Branch;
      return Response.json(await Cloudflare.branchCoordinator(namespace, repository, branch).timeline());
    }
    // `ci ssh` (ssh.ts): never under /runs, whose routes a workload may use too.
    if (path === "/ssh" && request.method === "POST") {
      const key = environment.EFFECT_CI_API_TOKEN, origin = request.headers.get("origin");
      if (!access && !(key && request.headers.get("authorization") === `Bearer ${key}`)) return new Response("Unauthorized", { status: 401 });
      // A page on another site can't send this for a person who is signed in here.
      if (origin !== null && origin !== new URL(request.url).origin || request.headers.get("content-type")?.split(";")[0]?.trim() !== "application/json")
        return new Response("Unauthorized", { status: 401 });
      return startSsh(request, environment, context.exports);
    }
    const token = environment.EFFECT_CI_API_TOKEN;
    const signedIn = access || Boolean(token && request.headers.get("authorization") === `Bearer ${token}`);
    // The signed-in landing page: Access, or the configured API token.
    if (path === "/" && request.method === "GET") {
      if (!signedIn) return new Response("Unauthorized", { status: 401 });
      return hostHome(request, environment.EFFECT_CI_CLI_VERSION);
    }
    // Each commit's run and checks, for the repository browser's commit list (commit-checks.ts).
    if (path === "/api/checks" && request.method === "GET") {
      if (!signedIn) return new Response("Unauthorized", { status: 401 });
      return checksRoute(request, () => effectCIWorkflow(context), () => runIndex(context.exports), repos => imageStore(context.exports).latestRuns(repos), async repo => {
        const main = await repositoryBranch(environment, repo).catch(() => "main"), { read } = await imageStore(context.exports).queues(repo, main);
        return [...new Set([main, ...read?.protects ?? []])];
      });
    }
    // The repository browser (repo-browser.ts): read-only, for the same signed-in callers.
    if (isRepoBrowserRoute(path)) {
      if (!signedIn) return new Response("Unauthorized", { status: 401 });
      if (!environment.ARTIFACTS || !environment.EFFECT_CI_ARTIFACTS_NAMESPACE) return new Response("This host has no Artifacts namespace\n", { status: 404 });
      return repoBrowser(request, environment.ARTIFACTS, environment.EFFECT_CI_ARTIFACTS_NAMESPACE, repos => imageStore(context.exports).lastLandings(repos));
    }
    return new Response("Not found", { status: 404 });
  }
}

/** `POST /ssh`: a run of one check of the caller's last push, or the one that goes already. It runs as the event that the push
 * did, and counts for nothing (`sshOf`). */
const startSsh = async (request: Request, environment: Environment, exports: unknown): Promise<Response> => {
  const no = (status: number, message: string) => Response.json({ message }, { status });
  const asked = await request.json().then(body => Schema.decodeUnknownOption(SshAsk)(body), () => Option.none());
  if (Option.isNone(asked)) return no(400, "This host can't read what ci ssh asked: update the host or the CLI");
  const { repo, branch, commits, check, yes, accounts } = asked.value, index = runIndex(exports), account = environment.EFFECT_CI_DEPLOY_ACCOUNT_ID;
  if (account && !accounts.includes(account)) return no(403, "cf is signed in, but not to the Cloudflare account this host is in, so it can't get into its machines. Sign in to that one: cf auth login");
  if (!environment.ARTIFACTS || !await artifactsRemote(environment.ARTIFACTS, repo)) return no(404, `This host has no repository ${repo}`);
  using artifacts = await environment.ARTIFACTS.get(repo);
  const { remote, defaultBranch } = await artifacts.info(), main = defaultBranch || "main";
  let pushed: string | undefined;
  for (const commit of commits) if (!pushed && await artifacts.readCommit(commit).catch(() => null)) pushed = commit;
  if (!pushed) return no(404, "The host has none of this checkout's last commits: ci push first");
  const { refused, lines } = await refusedByBudget(index);
  if (refused) return no(402, lines.join("\n"));
  const workflow = effectCIWorkflow({ exports }), key = sshKey(pushed, check), going = await index.runFor(repo, key);
  // The next command finds the same machine. One that can't be asked is left alone.
  if (going && !await runEnded(workflow as unknown as Parameters<typeof runEnded>[0], going).catch(() => true)) return Response.json({ run: going, commit: pushed, joined: true } satisfies SshStarted);
  // Not landed: its push was checked in the queue.
  const base = branch === main && !await index.landed!(repo, main, pushed) ? main : undefined, id = sshRunId(repo, pushed, check);
  await index.setRunFor(repo, key, id);
  await workflow.create({ id, params: { trigger: "remote", repository: remote, revision: pushed, ref: base ? queueRef(base, pushed) : `refs/heads/${branch}`,
    ssh: { check, ...(yes ? { yes } : {}), ...(base ? { base } : {}) } } as unknown as GitHubCloudflare.WorkflowParameters });
  console.info("[ssh] started", { id, repo, revision: pushed, check });
  return Response.json({ run: id, commit: pushed } satisfies SshStarted);
};

/** A pushed repository's remote, as runs name it; undefined when there is no such repository. */
const artifactsRemote = async (binding: Artifacts, repo: string) => {
  try { using artifacts = await binding.get(repo); return (await artifacts.info()).remote; }
  catch { return undefined; }
};

/** Started by the Workflow event subscription for every push to the host's
 * namespace. Starts the pushed commit's run under its deterministic ID, so a run
 * `effect-ci push` already started is not started again. */
export class ArtifactsPushWorkflow extends WorkflowEntrypoint<Environment, unknown> {
  override async run(event: Readonly<WorkflowEvent<unknown>>, step: WorkflowStep) {
    const result = await step.do("start run", async () => {
      const result = await dispatchArtifactsPush(event.payload, this.env, effectCIWorkflow(this.ctx), runIndex(this.ctx.exports), answered(this.env, this.ctx.exports, undefined, work => this.ctx.waitUntil(work)));
      console.info("[artifacts-push]", result);
      return result;
    });
    // A push that moves the default branch re-reads `export const schedule` (repository-schedule.ts).
    const push = pushedBranch(event.payload, this.env);
    if (push) {
      await step.do("arm schedule", async () => {
        const schedules = (this.ctx.exports as unknown as { readonly Branch: DurableObjectNamespace<Branch> }).Branch;
        const armed = await armRepositorySchedule(this.env, scheduleAlarm(schedules), push);
        console.info("[schedule] armed", { repo: push.repo, ...armed });
        return armed;
      });
    }
    return result;
  }
}

/** 4 vCPU (GitHub `ubuntu-latest` parity), 4 GiB, 10 GB; `CI.container` around a step changes it. */
export const hostInstance: Cloudflare.ContainerInstance = { vcpu: 4, memoryMib: 4096, diskMb: 10_000 };
const instance = (environment: Environment): Cloudflare.ContainerInstance =>
  instanceTypes.includes(environment.EFFECT_CI_INSTANCE_TYPE as InstanceType)
    ? environment.EFFECT_CI_INSTANCE_TYPE as InstanceType : hostInstance;

/** The image build a run asked for (`build`, set only by the host, below). */
const buildRequest = (parameters: GitHubCloudflare.WorkflowParameters): IdentifiedImage | undefined => {
  const image = GitHubCloudflare.runBuild(parameters);
  const { path, name, inputs } = (parameters as { readonly build?: { readonly path?: unknown; readonly name?: unknown; readonly inputs?: unknown } }).build ?? {};
  const plain = (path: unknown): path is string => typeof path === "string" && /^[A-Za-z0-9_@+./-]{1,300}$/.test(path) && path.split("/").every(part => part !== "" && part !== "." && part !== "..");
  if (!image || !isImageRecordName(name) || !plain(path) || (inputs !== undefined && !(Array.isArray(inputs) && inputs.every(plain)))) return undefined;
  return { image, path, name, ...(inputs ? { inputs } : {}) };
};

/** The value this run's commands get for each of `secrets`, null for none. The deploy token is minted for
 * each run: it counts by the account it deploys to. */
const givenSecrets = async (environment: Environment, exports: unknown, parameters: GitHubCloudflare.WorkflowParameters, secrets: ReadonlyArray<string>) => {
  const remote = parameters.trigger === "remote" ? parameters : undefined;
  const landed = needsLanded(secrets) && await (remote?.event ? landedEventRun : hostLandedRun)(environment, exports, parameters);
  const held = runSecrets(hostSecrets(environment), landed);
  const deploys = deployTokenFor(environment, { landed, ...(parameters.ref ? { ref: parameters.ref } : {}), event: remote?.event, queue: remote?.queue });
  return Object.fromEntries(secrets.map(name => [name, name === deployTokenName && deploys ? `account ${environment.EFFECT_CI_DEPLOY_ACCOUNT_ID}`
    : held[name] ?? (isWithheld(environment)(name) ? "\0withheld" : null)]));
};
/** Whether this host has `name`: a run that doesn't get it then isn't allowed to, which is not the same as nobody having set it. */
const isWithheld = (environment: Environment) => (name: string): boolean =>
  !!hostSecrets(environment)[name] || (name === deployTokenName && deployTokenKnown(environment));

/** Writes down in the host's Object that a run mints a token: its end asks there whether there is anything to revoke. */
const minting = (exports: unknown): Minting => run => imageStore(exports).minting(run);

/** The merge queue whose event the run's project sees. A `ci ssh` run only sees it: `queue` itself would land the commit. */
const queueOf = (parameters: GitHubCloudflare.RemoteWorkflowParameters): { readonly base: string } | undefined => {
  const base = sshOf(parameters)?.base;
  return base ? { base } : parameters.queue;
};
/** What identifies a run's event to runEnvironment. */
const runEventOf = (parameters: GitHubCloudflare.WorkflowParameters) => ({
  ...(parameters.ref ? { ref: parameters.ref } : {}),
  ...(parameters.trigger === "remote" && parameters.schedule ? { schedule: parameters.schedule } : {}),
  ...(parameters.trigger === "remote" && parameters.event ? { event: parameters.event } : {}),
  ...(parameters.trigger === "remote" && queueOf(parameters) ? { queue: queueOf(parameters)!, revision: parameters.revision } : {}),
});

/** What every command of a run is given that isn't secret, besides its event. */
const plainEnvironment = (environment: Environment, parameters: GitHubCloudflare.WorkflowParameters): Record<string, string> => ({
  EFFECT_CI_IMAGE: GitHubCloudflare.runImage(parameters) ?? "default",
  ...(runDependencies(parameters)?.imageRef ? { EFFECT_CI_DEPENDENCY_KEY: runDependencies(parameters)!.key! } : {}),
  ...(runDependencies(parameters)?.reason ? { EFFECT_CI_DEPENDENCY_REASON: runDependencies(parameters)!.reason! } : {}),
  // Where this host is (not secret), and whose images a deploy may remove (workflow-images.ts placeImages): a step in the
  // project may deploy the host itself. It gets the ones it names with CI.env.
  ...hostIdentity(environment), ...repositoryOnHost(environment, parameters.repository),
  ...(environment.EFFECT_CI_CLI_PACKAGE ? { EFFECT_CI_CLI_PACKAGE: environment.EFFECT_CI_CLI_PACKAGE } : {}),
});

/** The plain variables this run's commands get. A name the operator holds as a secret isn't one.
 * CLOUDFLARE_ACCOUNT_ID comes only with a deploy token. */
const givenPlain = async (environment: Environment, exports: unknown, parameters: GitHubCloudflare.WorkflowParameters): Promise<Record<string, string>> => {
  const event = runEventOf(parameters), held = hostSecrets(environment);
  const deploys = deployTokenFor(environment, { ...event, landed: await ("event" in event ? landedEventRun : hostLandedRun)(environment, exports, parameters) });
  // The commit too: a check's event has it, from the checkout.
  const plain = { EFFECT_CI_REVISION: parameters.revision, ...await runEnvironment(environment, { instanceId: "", ...event, landed: false }, minting(exports)), ...plainEnvironment(environment, parameters),
    ...(deploys ? { CLOUDFLARE_ACCOUNT_ID: environment.EFFECT_CI_DEPLOY_ACCOUNT_ID! } : {}) };
  return Object.fromEntries(Object.entries(plain).filter(([name]) => !Object.hasOwn(held, name) && name !== deployTokenName));
};

/** The newest commit on the default branch, when it landed after this run's. An event's or a schedule's run has no ref. */
const landedLater = async (host: Environment, exports: unknown, parameters: GitHubCloudflare.WorkflowParameters): Promise<string | undefined> => {
  const repo = artifactsRepoName(host, parameters.repository);
  if (!repo || !host.ARTIFACTS || (parameters.trigger === "remote" && parameters.queue)) return undefined;
  using artifacts = await host.ARTIFACTS.get(repo);
  const branch = (await artifacts.info()).defaultBranch || "main", index = runIndex(exports);
  if ((parameters.ref && parameters.ref !== `refs/heads/${branch}`) || !await index.landed?.(repo, branch, parameters.revision)) return undefined;
  const [newest] = await index.landings?.(repo, branch) ?? [];
  return newest === parameters.revision ? undefined : newest;
};

/** With what it asks each coordinator and Artifacts timed, for `ci profile`. */
const timedSupersede = (plain: Awaited<ReturnType<typeof runSupersede>>, calls: Calls | undefined) => plain && calls ? { ...plain, coordinator: timedCalls(calls, "coordinator", plain.coordinator),
  ...(plain.fallback ? { fallback: timedCalls(calls, "main's coordinator", plain.fallback) } : {}),
  ...(plain.shared ? { shared: timedCalls(calls, "every branch's answers", plain.shared) } : {}),
  ...(plain.landedFrom ? { landedFrom: timedCalls(calls, "queue's coordinator", plain.landedFrom) } : {}),
  changes: (from: string, to: string) => calls.time("worker", "changes between commits", () => plain.changes(from, to)),
  ...(plain.pushed ? { pushed: (commit?: string) => calls.time("worker", "the branch's own runs", () => plain.pushed!(commit)) } : {}),
  ...(plain.landings ? { landings: () => calls.time("worker", "what landed", () => plain.landings!()) } : {}),
  ...(plain.mainLandings ? { mainLandings: () => calls.time("worker", "what landed", () => plain.mainLandings!()) } : {}),
  ...(plain.variables ? { variables: { ...plain.variables, ...(plain.variables.plain ? { plain: () => calls.time("worker", "givenPlain", async () => plain.variables!.plain!()) } : {}) } } : {}) } : plain;
/** Supersede per check, by inputs, on the pushed branch (the Branch Object). */
const runSupersede = async (environment: unknown, { exports, parameters }: { readonly exports: unknown; readonly parameters: GitHubCloudflare.WorkflowParameters }) => {
  const host = environment as Environment;
  const repo = artifactsRepoName(host, parameters.repository);
  if (!repo || !host.ARTIFACTS || GitHubCloudflare.runBuild(parameters) || sshOf(parameters)) return undefined;
  const known = (await defaultRef(host, parameters))?.slice("refs/heads/".length);
  const ask = async () => { using artifacts = await host.ARTIFACTS!.get(repo); return (await artifacts.info()).defaultBranch; };
  const defaultBranch = known ?? await ask();
  const queue = parameters.trigger === "remote" ? parameters.queue : undefined, dependencies = runDependencies(parameters);
  const namespace = (exports as { readonly Branch: DurableObjectNamespace }).Branch;
  /** There was no queue, so nothing checked it before it landed. */
  const landedFirst = async (branch: string) => !!await runIndex(exports).landedFirst?.(repo, branch, parameters.revision).catch(() => false);
  return Cloudflare.branchSupersede({
    variables: { given: secrets => givenSecrets(host, exports, parameters, secrets), plain: () => givenPlain(host, exports, parameters), seal: Cloudflare.variableSeal(namespace, parameters.repository) },
    ...(queue ? { queue, landings: async () => await runIndex(exports).landings?.(repo, queue.base) ?? [] } : {}),
    // The branch's own run of what its queue landed: that queue's passes count. Without one it is a branch like any other.
    ...(!queue && defaultBranch && parameters.ref?.startsWith("refs/heads/") && parameters.ref !== `refs/heads/${defaultBranch}` && await runIndex(exports).landed?.(repo, parameters.ref.slice(11), parameters.revision).catch(() => false) && !await landedFirst(parameters.ref.slice(11)) ? { fromQueue: true } : {}),
    ...(!queue && defaultBranch && parameters.ref === `refs/heads/${defaultBranch}` && await landedFirst(defaultBranch) ? { landedFirst: true } : {}),
    ...(queue ? {
      pushed: commit => (commit ? pushedRuns(runIndex(exports), repo, commit) : pushedRunsLike(host, runIndex(exports), repo, parameters.revision)).catch(() => undefined) } : {}),
    namespace,
    repository: parameters.repository, ref: parameters.ref, revision: parameters.revision, defaultBranch: defaultBranch || "main",
    alive: async run => !await runEnded(effectCIWorkflow({ exports }) as unknown as Parameters<typeof runEnded>[0], run.replace(/:.*$/, "")),
    landed: async () => await runIndex(exports).landings?.(repo, defaultBranch || "main") ?? [],
    mainRun: async (run, commit) => (run === landedRunId(repo, defaultBranch || "main", commit) || run === await runIndex(exports).runFor(repo, landedRunKey(defaultBranch || "main", commit))) && !!await runIndex(exports).landed?.(repo, defaultBranch || "main", commit),
    changes: Cloudflare.artifactsChanges(host.ARTIFACTS, repo), environment: imageContents(parameters), check: isCheckRun,
    ...(dependencies?.key ? { installed: { key: dependencies.key, made: dependencies.made ?? {} } } : {}),
    ...(host.EFFECT_CI_CLI_VERSION ? { version: host.EFFECT_CI_CLI_VERSION } : {}),
    ...(parameters.trigger === "remote" && parameters.force ? { forced: true } : {}),
  });
};
// A check's Container builds the same supersession for the checks it runs (check-launch.ts).
HostContainer.supersedeWith = (async (environment, context, calls) => timedSupersede(await runSupersede(environment, context), calls)) as typeof HostContainer.supersedeWith;
/** Read while the check's Container gets ready: the default branch's name, and what the commit changed since its parent. The isolate
 * remembers both, so the check's questions find most of what they compare. They still ask everything themselves, when they always did. */
HostContainer.prepareWith = async (environment, repository, revision) => {
  const host = environment as Environment, repo = artifactsRepoName(host, repository);
  if (!repo || !host.ARTIFACTS) return;
  const changes = async () => {
    using artifacts = await host.ARTIFACTS!.get(repo);
    const parent = (await artifacts.readCommit(revision))?.parents[0];
    if (parent) await Cloudflare.artifactsChanges(host.ARTIFACTS!, repo)(parent, revision);
  };
  await Promise.all([defaultRef(host, { trigger: "remote", repository, revision } as GitHubCloudflare.WorkflowParameters), changes()]);
};

/** The landed head's workflow manifest: which events its CI.on workflows handle (event-ingest.ts). */
const eventRoutes = (environment: Environment) => async (repo: string, revision: string): ReturnType<typeof workflowManifest> => {
  const loader = (environment as unknown as { LOADER?: WorkerLoader }).LOADER;
  if (!loader || !environment.ARTIFACTS || (environment.EFFECT_CI_PROJECT_ROOT ?? ".") !== ".") return { refused: "this host has no plan sandbox for it" };
  const manifest = await workflowManifest({ loader, artifacts: environment.ARTIFACTS, repo, revision, workflowPath: ".agents/ci.ts", goals: [], cwd: checkoutDirectory });
  return manifest;
};

const landingOf = async (environment: Environment, exports: unknown, repo: string, defaultBranch: string, pushed?: string): Promise<LandingSettings> => {
  const store = imageStore(exports);
  return landingSettings({ kept: () => store.queues(repo, defaultBranch), keep: read => store.keepQueues(repo, read), plan: commit => eventRoutes(environment)(repo, commit),
    head: async () => (await repositoryAt(environment.ARTIFACTS!, repo, `refs/heads/${defaultBranch}`)).head }, pushed);
};
Branch.settings = ((environment: Environment, exports: unknown, repo: string, branch: string) => async ({ pushed }: { readonly pushed: string }) => {
  const defaultBranch = await repositoryBranch(environment, repo);
  return CIInternal.queueOf((await landingOf(environment, exports, repo, defaultBranch, pushed)).queues, branch, defaultBranch);
}) as unknown as NonNullable<typeof Branch.settings>;

/** Plans the run's commit with no Container (plan-manifest.ts). */
const isolatePlanner = (environment: Environment, parameters: GitHubCloudflare.WorkflowParameters) => {
  const loader = (environment as unknown as { LOADER?: WorkerLoader }).LOADER;
  const repo = artifactsRepoName(environment, parameters.repository);
  const artifacts = environment.ARTIFACTS;
  if (!loader || !repo || !artifacts || GitHubCloudflare.runBuild(parameters) || !/^[a-f0-9]{40}$/.test(parameters.revision)) return undefined;
  const event = planEvent(parameters.trigger === "remote" ? { revision: parameters.revision, ...(parameters.ref ? { ref: parameters.ref } : {}),
    ...(queueOf(parameters) ? { queue: queueOf(parameters)! } : {}), ...(parameters.schedule ? { schedule: parameters.schedule } : {}),
    ...(parameters.event ? { event: parameters.event } : {}) } : {});
  return (goals: ReadonlyArray<string>, workflowPath: string, image = GitHubCloudflare.runImage(parameters), failed?: ReadonlyArray<CIInternal.FailedCheck>) => workflowManifest({ workflowPath, goals, cwd: checkoutDirectory, event,
    image, failed, loader, artifacts, repo, revision: parameters.revision });
};

/** The host's effect-ci and the one the run's commit installs (a laptop runs that one). */
const cliVersions = async (environment: Environment, parameters: GitHubCloudflare.WorkflowParameters) => {
  const host = environment.EFFECT_CI_CLI_VERSION, repo = artifactsRepoName(environment, parameters.repository), artifacts = environment.ARTIFACTS;
  if (!host || !repo || !artifacts || !/^[a-f0-9]{40}$/.test(parameters.revision)) return undefined;
  const project = await commitCliVersion({ artifacts, repo, revision: parameters.revision });
  return project ? { host, project } : undefined;
};

/** The host's name and account, for a project step that deploys the host (.agents/ci.ts `deploy host`).
 * Plain variables, not secrets: a secret's value is scrubbed from all output, and a name like
 * `effect-ci` would scrub the CLI's own markers. */
export const hostIdentity = (environment: Pick<Environment, "EFFECT_CI_HOST_NAME" | "EFFECT_CI_DEPLOY_ACCOUNT_ID">) => ({
  ...(environment.EFFECT_CI_HOST_NAME ? { EFFECT_CI_HOST_NAME: environment.EFFECT_CI_HOST_NAME } : {}),
  ...(environment.EFFECT_CI_DEPLOY_ACCOUNT_ID ? { EFFECT_CI_DEPLOY_ACCOUNT_ID: environment.EFFECT_CI_DEPLOY_ACCOUNT_ID } : {}),
});

const repositoryOnHost = (environment: Environment, repository: string) => {
  const name = environment.ARTIFACTS && artifactsRepoName(environment, repository);
  return name ? { EFFECT_CI_HOST_REPOSITORY: name } : {};
};

/** The event the run's project sees (deploy-credentials.ts's runEnvironment), as a CI event. */
const projectEvent = (parameters: GitHubCloudflare.WorkflowParameters): { readonly event?: CI.Event } => {
  if (parameters.trigger !== "remote") return {};
  const event = runEventName({ ...(parameters.ref ? { ref: parameters.ref } : {}), ...(queueOf(parameters) ? { queue: queueOf(parameters)! } : {}),
    ...(parameters.schedule ? { schedule: parameters.schedule } : {}), ...(parameters.event ? { event: parameters.event } : {}) });
  return event ? { event: CIInternal.eventFromName(event.name, { provider: "cloudflare", ...(event.ref ? { ref: event.ref } : {}),
    ...(parameters.event ? { payload: parameters.event.payload } : {}) }) } : {};
};

/** Stops a Container for good: its Object writes that down before this returns, and a call lost to
 * the Object's restart (a deploy) is made again, on a fresh stub. */
const releaseContainer = (exports: unknown, name: string, reason: string, frees?: { readonly instance: string; readonly stepId: string }): Promise<boolean> => retryInternal(() =>
  (exports as { WorkspaceContainer: DurableObjectNamespace<WorkspaceContainer> }).WorkspaceContainer.getByName(name).release(reason, frees), 500, 5, () => true)
  .catch(error => { console.warn("[workspace] not released", reason, String(error)); throw error; });

/** The CI.image each attempt's plan asked for, by the attempt's own parameters: in memory, as a replay asks again. */
const imageAsks = new WeakMap<object, ImageAsk>();
const replacedChecks = new WeakMap<object, Replaced>();
/** The Containers this try of a run is done with. They stop beside its last steps: it ends once they have. */
const releasing = new WeakMap<object, Array<Promise<unknown>>>();
const besideTheEnd = async (parameters: object, work: Promise<unknown>): Promise<void> => {
  const going = releasing.get(parameters);
  if (going) going.push(work); else await work;
};
/** Where each attempt says how a check ended, by the attempt's own parameters. */
const checkEnds = new WeakMap<object, (end: CheckEnd) => void>();
/** Each attempt's Workflow steps, by the attempt's own parameters. */
const attemptSteps = new WeakMap<object, WorkflowStep>();
/** Waits, by event, until another run's `attempt` of a check ended. */
const otherRunsCheck = async (parameters: object, stepId: string, attempt: Cloudflare.CheckAttempt, ends: (event: Parameters<typeof Cloudflare.attemptEnds>[3]) => Promise<void>) => {
  const step = attemptSteps.get(parameters), type = `ended-${createHash("sha256").update(attempt.id).digest("hex")}`;
  if (step) await ends({ type, wait: () => step.waitForEvent(`waits:${JSON.stringify(stepId)}:${attempt.run}`, { type, timeout: "1 hour" }) });
};
/** What ran inside each check's `ci run` and why it ran, by the attempt's own parameters: a check's end keeps it (`ci profile`). */
const checksRan = new WeakMap<object, Map<string, Cloudflare.CommandRan>>();

/** How each attempt was planned and what it asked, by the attempt's own parameters (kept-plan.ts). */
const plans = new WeakMap<object, { plan?: RunPlan | undefined; readonly asked: Map<string, AskedCommand> }>();
/** Where the list that may answer a push is (`ref`), where its own green run keeps one (`keep`), and that run. A queued commit's
 * counts only once it landed (host-object.ts `setLanded`). Any other kind of run neither gives an answer nor gets one. */
const keptBranch = async (environment: Environment, parameters: GitHubCloudflare.WorkflowParameters) => {
  const repo = artifactsRepoName(environment, parameters.repository);
  if (!repo || parameters.trigger !== "remote" || sshOf(parameters) || !parameters.ref || parameters.schedule || parameters.event || parameters.targets || parameters.target
    || projectSelection(parameters)) return undefined;
  const { ref, revision, queue } = parameters;
  if (queue) return { repo, ref: queueRef(queue.base, "landed"), keep: queueRef(queue.base, revision), run: queueRunId(repo, queue.base, revision) };
  if (!ref.startsWith("refs/heads/")) return undefined;
  const main = ref === await defaultRef(environment, parameters) ? ref.slice("refs/heads/".length) : undefined;
  return { repo, ref, keep: ref, run: main ? landedRunId(repo, main, revision) : artifactsRunId(repo, revision), ...(main ? { main } : {}) };
};
/** Main's list, for a branch that has none yet: it answers no push, but its checks are worth asking about. */
const mainsPlan = async (environment: Environment, exports: unknown, parameters: GitHubCloudflare.WorkflowParameters, { repo, main }: { readonly repo: string; readonly main?: string }) => {
  const ref = parameters.trigger === "remote" && !parameters.queue && !main ? await defaultRef(environment, parameters) : undefined;
  if (!ref) return undefined;
  const [own, queued] = await Promise.all([ref, queueRef(ref.slice("refs/heads/".length), "landed")].map(async at => imageStore(exports).keptPlan(repo, at)));
  // Every landing's checks ran in the queue, while main itself may not have run for months. One made in a Container is
  // compared with what the last run printed, which may be main's own.
  return queued && "reads" in queued.plan ? queued : own ?? queued;
};
/** Whether nothing else shipped, or still may, since the default branch's last green run: every other run there
 * ended, and the commit landed right after that run's, or after one that same run answered. */
const nothingSince = async (exports: unknown, { repo, ref, main }: { readonly repo: string; readonly ref: string; readonly main: string }, kept: KeptPlan, revision: string): Promise<boolean> => {
  const index = runIndex(exports), workflow = effectCIWorkflow({ exports }) as unknown as Parameters<typeof runEnded>[0];
  const [going, [newest, before]] = await Promise.all([imageStore(exports).plansGoing(repo, ref), index.landings!(repo, main)]);
  if (newest !== revision || !before) return false;
  if (before !== kept.commit && (await index.answeredBy!(landedRunId(repo, main, before)))?.run !== kept.run) return false;
  return (await Promise.all(going.map(run => runEnded(workflow, run)))).every(Boolean);
};
const projectRoot = (environment: Environment) => environment.EFFECT_CI_PROJECT_ROOT ?? ".";
/** The CI.image an attempt runs in (host-images.ts `inRequiredImage`). */
const attemptImage = (parameters: GitHubCloudflare.WorkflowParameters): KeptPlan["image"] => {
  const image = GitHubCloudflare.runImage(parameters), { imageName: name, imagePath: path } = parameters as { readonly imageName?: string; readonly imagePath?: string };
  return image && name && path ? { image, name, path } : undefined;
};
/** The reuse questions of one commit, over one supersession. */
const reuseQuestion = async (environment: Environment, exports: unknown, parameters: GitHubCloudflare.WorkflowParameters, run: string, calls: Calls = new Cloudflare.SpanLog()) => {
  const plain = await calls.time("worker", "runSupersede", () => runSupersede(environment, { exports, parameters }));
  const supersede = timedSupersede(plain, calls);
  let already = false;
  return supersede && { already: () => already, changes: (from: string) => supersede.changes(from, parameters.revision),
    /** `goesOn`: called with another run's attempt that still checks the same, and what waits for it. */
    ask: async (check: AskedCommand, goesOn?: (attempt: Cloudflare.CheckAttempt, ends: (event: Parameters<typeof Cloudflare.attemptEnds>[3]) => Promise<void>) => void) => {
      const asked = { stepId: check.stepId, command: check.command, cwd: check.cwd, variables: await calls.time("worker", "sealedVariables", () => Cloudflare.sealedVariables(supersede, check.secrets, check.answers)), run, commit: parameters.revision };
      return await Cloudflare.reusedResult(supersede, asked, () => { already = true; }, goesOn && (attempt => goesOn(attempt, event => Cloudflare.attemptEnds(supersede, asked, attempt, event))));
    } };
};
/** The checks of a pushed commit, planned for its own event and with no Container, as its run would ask about them. Undefined: a run decides.
 * `image`: the CI.image its run has to ask for, every check in it. */
const plannedByPush = async (environment: Environment, pushed: GitHubCloudflare.WorkflowParameters, image?: KeptPlan["image"]) => {
  const { event } = projectEvent(pushed), plan = projectRoot(environment) === "." ? isolatePlanner(environment, pushed) : undefined;
  let planned = await plan?.([], ".agents/ci.ts");
  if (image) {
    if (!planned || "refused" in planned) return undefined;
    const { imaged } = planned.planned as { readonly imaged?: ReadonlyArray<string> }, asked = requiredImage(imageAsked(planned.planned) ?? "", projectRoot(environment));
    if (asked?.image !== image.image || asked.path !== image.path) return undefined;
    planned = await plan!([], ".agents/ci.ts", image.image);
    if ("refused" in planned || imaged && checksBeforeImage(planned.planned, imaged, event).length) return undefined;
  }
  const own = planned && !("refused" in planned) ? answerableChecks(planned.planned, event) : undefined;
  return own && { checks: own.checks.map(checkCommands({ root: ".", reports: true, trusted: true, event }).askedCheck), skipped: own.skipped };
};
/** The run of a queued commit, or of the branch it squashes, that passed on its branch: not the one of what landed last. */
const passOnBranch = async (environment: Environment, exports: unknown, repo: string, revision: string): Promise<{ readonly run: string; readonly commit?: string; readonly why: string } | undefined> => {
  const workflow = effectCIWorkflow({ exports }) as unknown as Parameters<typeof runPhase>[0], pushed = await pushedRunsLike(environment, runIndex(exports), repo, revision).catch(() => undefined);
  for (const run of [...pushed?.runs ?? []].reverse()) if (await runPhase(workflow, run).catch(() => undefined) === "passed") return { run, why: `already passed on ${pushed!.branch}` };
  // The branch's last push started no run: an earlier one of that branch answered it.
  for (const run of pushed?.runs ?? []) {
    const by = await runIndex(exports).answeredBy?.(run).catch(() => undefined);
    if (by) return { run: by.run, commit: by.commit, why: `already passed on ${pushed!.branch}` };
  }
  // Its checks passed one by one, over more than one run.
  return undefined;
};
/** The run a pusher's line links to: the one all its reused passes ran in, while that run is there. No link beats a wrong one. */
const answerLink = async (exports: unknown, { run, reused = [] }: AnsweredBy): Promise<{ readonly link?: string }> => {
  const runs = new Set(reused.map(check => check.run)), [link] = reused.length ? runs : [run];
  if (!link || runs.size > 1) return {};
  // A host that can't tell shows none: the answer itself stands.
  return await (async () => mayExist(effectCIWorkflow({ exports }) as unknown as Parameters<typeof mayExist>[0], link))().catch(() => false) ? { link } : {};
};
/** How long a Container that a push started waits for its run, and holds a slot: a run asks within a few seconds. */
const aheadMs = 60_000;
/** Which of a run's `mustRun.ahead` no check has released yet, by the run's instance. */
const startedAhead = new Map<string, Set<string>>();
/** Frees a check's Container, and its slot in the host's Container budget (or its place in the queue). */
const releaseCheck = async (exports: unknown, parameters: GitHubCloudflare.WorkflowParameters, instanceId: string, stepId: string) => {
  startedAhead.get(instanceId)?.delete(stepId);
  const storing = await releaseContainer(exports, Cloudflare.forkedWorkspaceName(GitHubCloudflare.runWorkspaceId(parameters, instanceId), stepId), "Check finished", { instance: instanceId, stepId }).catch(() => false);
  // One that still stores Vite+ results keeps its slot, and frees it once it stopped.
  if (!storing) await containerBudget(exports).release(instanceId, stepId).catch(() => undefined);
};
/** The green run that answers a push: no Workflow, Container or checkout. Any failure here only means a run.
 * When a run must decide, the Containers of the checks it starts with start beside it (`startAhead`). */
export const answered = (environment: Environment, exports: unknown, calls: Calls = new Cloudflare.SpanLog(), later?: (work: Promise<unknown>) => void): Answered => Object.assign(async ({ repository, ref, revision, queue }: Parameters<Answered>[0], wanted?: Promise<boolean>): ReturnType<Answered> => {
  const started = Date.now(), pushed: GitHubCloudflare.WorkflowParameters = { trigger: "remote", repository, ref, revision, ...(queue ? { queue } : {}) };
  try {
    const at = await keptBranch(environment, pushed), own = at && await calls.time("worker", "host.keptPlan", async () => imageStore(exports).keptPlan(at.repo, at.ref));
    const kept = own ?? (at && await calls.time("worker", "host.keptPlan", () => mainsPlan(environment, exports, pushed, at)));
    if (!at || !kept || kept.root !== projectRoot(environment)) return undefined;
    if (at.main && !await calls.time("worker", "nothingSince", () => nothingSince(exports, { ...at, main: at.main! }, kept, revision))) return undefined;
    const id = at.run;
    // Lists written before this version have no `first`.
    const first = new Map((kept.plan.first ?? []).filter(check => own || !check.conditional).map(check => [check.stepId, check]));
    // What landed was checked in the queue: main's run rarely needs one of these.
    if (!at.main && kept.commit !== revision && !kept.image) later?.(wakeChecks(exports, pushed, id, [...first.keys()]));
    const timed = environment.ARTIFACTS ? { ...environment, ARTIFACTS: timedCalls(calls, "artifacts", environment.ARTIFACTS, { get: "artifacts" }) } : environment;
    // Every question below needs this, and the isolate remembers what it reads: beside the image's choice, not after it.
    // `later`: other requests may wait for the same read, so this push doesn't end before it does.
    if (timed.ARTIFACTS) { const early = Cloudflare.artifactsChanges(timed.ARTIFACTS, at.repo)(kept.commit, revision).catch(() => undefined); later?.(early); }
    // As early: only a pusher's words need it.
    const onBranch = queue && calls.time("worker", "the branch's pass", () => passOnBranch(timed, exports, at.repo, revision)).catch(() => undefined);
    if (onBranch) later?.(onBranch);
    let asked: { readonly parameters: GitHubCloudflare.WorkflowParameters; readonly question: Awaited<ReturnType<typeof reuseQuestion>> } | undefined;
    const answers = new Map<string, Promise<Cloudflare.ReusedCheck | undefined>>();
    /** The checks another run is still at. This push's run waits for that one's result, so it starts nothing for them, and asks again. */
    const goingOn = new Set<string>();
    const ask = async (check: AskedCommand) => {
      const key = await askedKey(check), known = answers.get(key) ?? calls.time("worker", "reuse question", () => asked!.question!.ask(check, () => { goingOn.add(key); }));
      answers.set(key, known);
      return known;
    };
    const asking = async () => {
      // Its own image, by what this commit builds it from. Another one, or one the host can't read, is a run's to build.
      const image = kept.image && { ...kept.image, ...await calls.time("worker", "image", () => imageHost(timed, exports, id, pushed, async () => {}).resolve(kept.image!)) };
      if (image && image.name !== kept.image!.name || image?.name === await unreadImageName(id, image?.path ?? "")) return undefined;
      const dependencies = await calls.time("worker", "startDependencies", () => startDependencies(timed, exports, pushed, kept.root, image));
      const parameters = { ...pushed, ...(image ? { image: image.image, imageName: image.name } : {}), ...(dependencies.imageRef ? { imageRef: dependencies.imageRef } : {}), dependencies } as unknown as GitHubCloudflare.WorkflowParameters;
      const contents = await calls.time("worker", "identifyContents", () => identifyContents(environment, parameters, id));
      // Asking may take a pass, and writes that down.
      if (!await (wanted ?? true)) return undefined;
      const question = await reuseQuestion(timed, exports, { ...parameters, imageContents: contents } as unknown as GitHubCloudflare.WorkflowParameters, id, calls);
      asked = { parameters, question };
      return question && { changes: question.changes, ask: (check: AskedCommand) => ask(check) };
    };
    // Only the newest landing gets here (`nothingSince`). The queue's own candidates and other branches have no part in main's list.
    const landing = at.main ? { commit: revision, coordinator: timedCalls(calls, "coordinator",
      Cloudflare.branchCoordinator((exports as { readonly Branch: DurableObjectNamespace }).Branch, repository, at.main)) } : undefined;
    // Of main's, only the checks this branch's run starts with too, whatever its event.
    const told = await askKept(kept, asking(), landing, own ? kept.checks : kept.checks.filter(check => first.has(check.stepId)));
    if (!told || !asked) return undefined;
    const { same } = told, { parameters, question } = asked;
    let { mustRun } = told, by: AnsweredBy | undefined, asks = kept.checks;
    // Its own first push, which may need nothing: main's plan was made for another event, so this commit is planned for its own.
    if (!own && same && !mustRun.length && first.size) {
      const planned = await calls.time("worker", "plan", () => plannedByPush(timed, pushed, kept.image)).catch(error => { console.warn("[answer] not planned", String(error)); return undefined; });
      if (planned) {
        asks = planned.checks;
        const passed = await Promise.all(asks.map(async check => !!await ask(check)));
        mustRun = planned.checks.filter((_, index) => !passed[index]);
        if (!mustRun.length) by = { run: kept.run, commit: kept.commit, checks: planned.checks.map(check => check.stepId), skipped: planned.skipped, why: ["checks passed on main, nothing they read changed", ...planned.skipped].join("; ") };
      }
    } else by = own && same && !mustRun.length ? { run: kept.run, commit: kept.commit, ...(kept.commit !== revision && onlyCommitId(await question!.changes(kept.commit)) ? { why: `reused from ${kept.commit.slice(0, 7)}: only the commit id changed`, sameFiles: true as const } : {}) } : undefined;
    // Before anyone hears it: the next commit, the commit list and a push that asks for this run look here.
    if (by) await calls.time("worker", "host.setAnswered", async () => runIndex(exports).setAnswered!(id, by));
    // Each was asked above: its answer is there.
    const heard: AnsweredBy | undefined = by && { ...by, reused: (await Promise.all(asks.map(async check => { const pass = await ask(check); return pass ? [{ check: check.stepId, ...pass.reused }] : []; }))).flat() };
    const passed = heard && queue && question!.already() ? await onBranch ?? await passOnBranch(environment, exports, at.repo, revision) : undefined;
    const answer = heard && question!.already() ? queue ? { ...passed ?? { run: heard.run }, commit: passed?.commit ?? heard.commit, reused: heard.reused ?? [] } : { run: heard.run, commit: heard.commit, why: passedInQueue, reused: heard.reused ?? [] } : heard;
    console.info("[phase] answer", { revision, run: by?.run, ms: Date.now() - started });
    if (answer) return { ...answer, ...await answerLink(exports, answer) };
    // Its run starts in the host's image, which asks for the other one: nothing said here is about that.
    if (kept.image) return undefined;
    mustRun = (await Promise.all(mustRun.map(async check => goingOn.has(await askedKey(check)) ? [] : [check]))).flat();
    const ahead = same && later ? mustRun.flatMap(check => first.get(check.stepId) ?? []) : [];
    const { imageRef, dependencies } = parameters as { readonly imageRef?: string; readonly dependencies?: DependencyChoice };
    return { mustRun: { at: started, checks: await Promise.all(mustRun.map(askedKey)), ...(imageRef && dependencies ? { dependencies } : {}), ...(ahead.length ? { ahead: ahead.map(check => check.stepId) } : {}) },
      ...(ahead.length ? { startAhead: (run: string, of: AheadOf) => later!(startAhead(environment, exports, parameters, run, ahead, of)) } : {}) };
  } catch (error) { console.warn("[answer] a run decides", { revision, error: String(error) }); return undefined; }
}, { started: ({ repository, ref, revision, before }: Parameters<NonNullable<Answered["started"]>>[0]) => calls.time("worker", "coordinator.push", () =>
  Cloudflare.branchCoordinator((exports as { readonly Branch: DurableObjectNamespace }).Branch, repository, ref.slice("refs/heads/".length)).push(revision, before)) });
const workspaces = (exports: unknown) => (exports as { WorkspaceContainer: DurableObjectNamespace<WorkspaceContainer> }).WorkspaceContainer;
/** Wakes the Objects of the checks a run would start with: no slot, no Container, and nothing written. */
const wakeChecks = async (exports: unknown, parameters: GitHubCloudflare.WorkflowParameters, instanceId: string, checks: ReadonlyArray<string>) => {
  const workspace = GitHubCloudflare.runWorkspaceId(parameters, instanceId);
  await Promise.all(checks.map(async stepId => Cloudflare.wakeCheck(workspaces(exports), workspace, stepId))).catch(error => console.warn("[ahead] not woken", { run: instanceId, error: String(error) }));
};
/** Starts these checks' Containers while their run is being made, each with its slot first: only a free one that nobody waits for. */
const startAhead = async (environment: Environment, exports: unknown, parameters: GitHubCloudflare.WorkflowParameters, instanceId: string, checks: ReadonlyArray<FirstCheck>, { comes, based }: AheadOf) => {
  const container = hostContainer(environment, parameters), workspaceId = GitHubCloudflare.runWorkspaceId(parameters, instanceId), budget = containerBudget(exports), started = Date.now();
  const failed = (check: string) => (error: unknown) => console.warn("[ahead] the run starts it", { run: instanceId, check, error: String(error) });
  const free = (await Promise.all(checks.map(async check => await budget.acquireAhead(instanceId, check.stepId, aheadMs).catch(failed(check.stepId)) ? [check] : []))).flat();
  for (const { stepId } of checks) if (!free.some(check => check.stepId === stepId)) console.info("[phase] started ahead", { run: instanceId, check: stepId, slot: false, ms: Date.now() - started });
  if (!free.length) return;
  const starts = free.map(({ stepId, container: size }) => {
    const ahead = Cloudflare.checkAhead(workspaces(exports), { workspaceId, repository: parameters.repository, revision: parameters.revision, stepId, container, keepMs: aheadMs, ...(size ? { size } : {}) });
    return { ...ahead, stepId, up: ahead.start().then(() => true, error => { failed(stepId)(error); return false; }) };
  });
  const checkOut = (token: string | undefined) => Promise.all(starts.map(async ({ stepId, up, checkout }) => {
    if (!await up) return;
    // The push looks for the commit a checkout starts from: a check then needn't.
    await based;
    await checkout(token).then(() => console.info("[phase] started ahead", { run: instanceId, check: stepId, slot: true, ms: Date.now() - started }), failed(stepId));
  })).then(() => undefined);
  await Promise.all([
    // One read token for all of them.
    artifactsCheckout(environment, parameters)?.(checkOut).catch(failed("checkout")),
    comes.then(async yes => {
      if (!yes) await Promise.allSettled(starts.map(async ({ stepId, up, stop }) => { await up; await Promise.allSettled([stop("Its run didn't start"), budget.release(instanceId, stepId)]); }));
    }),
  ]);
};
Branch.answered = answered as unknown as NonNullable<typeof Branch.answered>;

/** The goals a run was started for; none means the project's own default. */
const runTargets = (parameters: GitHubCloudflare.WorkflowParameters): ReadonlyArray<string> => parameters.trigger === "remote"
  ? parameters.targets ?? (parameters.target ? [parameters.target] : []) : [];
/** What every run needs and none of its steps decide: its first plan and the CLI versions. */
const planAhead = (environment: Environment, parameters: GitHubCloudflare.WorkflowParameters) => {
  const project = projectSelection(parameters);
  const plan = (project?.root ?? projectRoot(environment)) === "." ? isolatePlanner(environment, parameters)?.(runTargets(parameters), project?.workflow ?? ".agents/ci.ts") : undefined;
  const versions = cliVersions(environment, parameters);
  for (const early of [plan, versions]) early?.catch(() => undefined);
  return { plan, versions };
};
/** `planAhead` by the run's instance, from the run's start until its program takes it. */
const plannedAhead = new Map<string, ReturnType<typeof planAhead>>();

const RunWorkflow = GitHubCloudflare.workflowEntrypoint(
  (environment, parameters, exports, instanceId) => {
    const image = GitHubCloudflare.runBuild(parameters);
    const dependencies = dependencyBuild(parameters);
    if (image && dependencies) return buildAndPush(image, install => writtenBuildCommand(image, dependencyDockerfile(dependencies, install), dependencies.base));
    if (image) {
      const build = buildRequest(parameters);
      if (!build) throw new Error(`The build of ${image} has no Dockerfile the host can read`);
      return imageBuildProgram(build);
    }
    const workspace = GitHubCloudflare.runWorkspaceId(parameters, instanceId);
    const root =
      (environment as unknown as { EFFECT_CI_PROJECT_ROOT?: string }).EFFECT_CI_PROJECT_ROOT ?? ".";
    const targets = runTargets(parameters);
    const project = projectSelection(parameters);
    const remote = parameters.trigger === "remote" ? parameters : undefined;
    const planner = isolatePlanner(environment as unknown as Environment, parameters);
    const { plan, versions } = plannedAhead.get(instanceId) ?? planAhead(environment as unknown as Environment, parameters);
    // Once: the run again in a CI.image plans in that image.
    plannedAhead.delete(instanceId);
    let first = plan;
    const planInIsolate: typeof planner = planner && ((...asked) => {
      // The program's first question is this one; those after it name what failed or an image.
      const early = asked.length === 2 ? first : undefined;
      first = undefined;
      return early ?? planner(...asked);
    });
    const mustRun = remote?.mustRun;
    return standaloneProgram(project?.root ?? root, targets, project?.workflow, remote?.verbose, remote?.force,
      async () => {
        const namespaces = await reuseNamespaces(environment as unknown as Environment, exports, parameters);
        return trustedEvidence(environment as unknown as ReceiptEnvironment, exports, parameters, namespaces, imageContents(parameters));
      },
      // The run's own passing checks become receipts, for main's run of the commit it landed (reuseNamespacesOf).
      async lines => {
        const { own } = await reuseNamespaces(environment as unknown as Environment, exports, parameters);
        const signed = await issueHostReceipts(environment as unknown as ReceiptEnvironment, exports, parameters, instanceId, lines, own, imageContents(parameters));
        console.info("[host-receipts]", { instanceId, namespace: own, signed });
      },
      // The host runs each check: it plans the project in a Container, then forks each check.
      // An unchanged check, by what it read, starts no Container at all.
      { runUrl: (environment as unknown as { readonly EFFECT_CI_PUBLIC_URL?: string }).EFFECT_CI_PUBLIC_URL ? `${new URL((environment as unknown as { readonly EFFECT_CI_PUBLIC_URL: string }).EFFECT_CI_PUBLIC_URL).origin}/runs/${instanceId}` : instanceId,
        containers: runContainers(environment as unknown as Environment), memoryMib: Cloudflare.instanceMemoryMib(instance(environment as unknown as Environment)),
        ...(signsReceipts(parameters) ? {} : { unsigned: true }),
        ...(sshOf(parameters) ? { ssh: { ...sshOf(parameters)!,
          say: says => attemptSteps.get(parameters)!.do(sshStep(says), async () => ({ ...says })),
          open: async stepId => {
            const account = (environment as unknown as Environment).EFFECT_CI_DEPLOY_ACCOUNT_ID;
            const container = await attemptSteps.get(parameters)!.do("ssh:close it off", () => workspaces(exports).getByName(Cloudflare.forkedWorkspaceName(workspace, stepId)).openForSsh());
            return { container, ...(account ? { account } : {}) };
          } } } : {}),
        ...projectEvent(parameters),
        releaseCheckpoint: handle => besideTheEnd(parameters, releaseSnapshot(environment as unknown as Environment, exports, instanceId, handle)
          .catch(error => console.warn("[approval-checkpoint] not released", { instanceId, error: String(error) }))),
        // Each check checks the commit out in its own Container; the run has one only when its plan needs it.
        checkout: Cloudflare.runCheckout(workspace, parameters.revision, checkoutDirectory),
        releasePlan: async () => { await releaseContainer(exports, workspace, "Planned"); },
        // A check's Container stops when its step ends, not ~26 s later when its Object goes idle.
        releaseCheck: stepId => {
          const started = Date.now();
          return besideTheEnd(parameters, releaseCheck(exports, parameters, instanceId, stepId)
            .then(() => console.info("[phase] check Container stopped", { revision: parameters.revision, check: stepId, ms: Date.now() - started })));
        },
        holds: stepId => (exports as { WorkspaceContainer: DurableObjectNamespace<WorkspaceContainer> }).WorkspaceContainer.getByName(Cloudflare.forkedWorkspaceName(workspace, stepId)).holds(),
        reuse: async (check, waits) => {
          // Kept for the next push, which has no answer of its own: its run asks.
          const { answers, ...asked } = check;
          plans.get(parameters)?.asked.set(check.stepId, asked);
          // The push that started this run just asked. In a CI.image it is another question, and a check that waited for
          // others asks again: an earlier commit's run may have passed it since.
          if (mustRun && !answers && Date.now() - mustRun.at < 10_000 && !GitHubCloudflare.runImage(parameters) && mustRun.checks.includes(await askedKey(check))) return false;
          const started = Date.now(), calls = new Cloudflare.SpanLog(), waited = new Set<string>();
          const question = await reuseQuestion(environment as unknown as Environment, exports, parameters, workspace, calls);
          let earlier: Awaited<ReturnType<NonNullable<typeof question>["ask"]>>;
          for (let again = true; again;) {
            let goesOn: (() => Promise<void>) | undefined;
            earlier = await question?.ask(check, waits && ((attempt, ends) => { if (!waited.has(attempt.id)) goesOn = async () => { waited.add(attempt.id); await otherRunsCheck(parameters, check.stepId, attempt, ends); }; }));
            again = !earlier && goesOn !== undefined;
            // Its result comes with no Container of this run's. Any failure here, and the check runs, as if nothing went on.
            await goesOn?.().catch(error => { console.warn("[check] stopped waiting for another run", { check: check.stepId, error: String(error) }); });
          }
          console.info("[phase] reuse question", { revision: parameters.revision, check: check.stepId, reused: !!earlier, ms: Date.now() - started, calls: callLines(calls.take(), started) });
          if (earlier && startedAhead.get(instanceId)?.has(check.stepId)) await releaseCheck(exports, parameters, instanceId, check.stepId);
          return earlier?.reused ?? false;
        },
        planned: plan => { const run = plans.get(parameters); if (run) run.plan = plan; },
        keptPlan: async () => {
          const host = environment as unknown as Environment, at = await keptBranch(host, parameters), kept = at && await imageStore(exports).keptPlan(at.repo, at.ref);
          const question = kept && "text" in kept.plan && kept.root === projectRoot(host) && kept.image?.name === attemptImage(parameters)?.name ? await reuseQuestion(host, exports, parameters, instanceId) : undefined;
          return question && await samePlan(kept!, question.ask, question.changes) ? kept!.plan : undefined;
        },
        // A scheduled run always asks: its step may do something else than on a push.
        ...(parameters.trigger === "remote" && parameters.schedule ? {} : { approved: async check => {
          const supersede = await runSupersede(environment, { exports, parameters });
          if (!supersede) return false;
          const given = async ({ secrets, answers, ...asked }: AskedCommand) => ({ ...asked, variables: await Cloudflare.sealedVariables(supersede, secrets, answers), run: workspace, commit: parameters.revision });
          return !!await Cloudflare.approvedResult(supersede, { ...await given(check), asked: check.asked, ahead: check.ahead === true, sameFiles: check.sameFiles, later: check.later && await Promise.all(check.later.map(given)) });
        } }),
        landedLater: () => landedLater(environment as unknown as Environment, exports, parameters),
        replaced: async stepId => replacedCommit(await (await runSupersede(environment, { exports, parameters }))?.coordinator.replaced(instanceId), stepId),
        checked: (parameters as { readonly checked?: ReadonlyArray<string> }).checked ?? [],
        alreadyReplaced: (parameters as { readonly replaced?: Replaced }).replaced ?? {},
        onReplaced: replaced => { replacedChecks.set(parameters, replaced); },
        askImage: ask => { imageAsks.set(parameters, ask); },
        ended: end => {
          const { calls: spans, because: known, notes } = checksRan.get(parameters)?.get(end.check) ?? {};
          // Where the host doesn't know what differs, this much is true of every check that ran.
          const because = known ?? (end.result === "passed" || end.result === "failed" ? { reason: "no-earlier-pass" } : undefined);
          checkEnds.get(parameters)?.({ ...end, ...(spans ? { spans } : {}), ...(because ? { because } : {}), ...(notes ? { notes } : {}) });
        },
        versions: () => versions,
        planInIsolate }).workflow;
  },
  {
    // No workspace cache: the run's image is its environment. A check's Container
    // starts from it and checks the commit out itself.
    cache: false,
    // Supersede per check, by inputs, on the pushed branch (the Branch Object). The
    // protected default branch never cancels; its commits go through the merge queue.
    supersede: (environment, context) => runSupersede(environment, context),
    // Each command runs in its Container's Durable Object, which sends the run its result
    // (WorkspaceContainer.notifyRun): the run waits on an event, never on an RPC or a poll.
    checkEvents: true,
    commandRan: (parameters, stepId, what) => { checksRan.set(parameters, (checksRan.get(parameters) ?? new Map()).set(stepId, what)); },
    // At most EFFECT_CI_MAX_CONTAINERS check Containers at once across the host's runs: a check
    // past it waits for a slot by event (container-budget.ts). A run's own plan Container doesn't count.
    containerSlots: (environment, { exports, instanceId, parameters }) => GitHubCloudflare.runBuild(parameters) ? undefined : {
      acquire: async (stepId, turn) => hostSteps.has(stepId) || containerBudget(exports).acquire(instanceId, stepId, turn,
        // What waits to land on main, and main's run of what landed, before every branch's checks.
        parameters.trigger === "remote" && !!parameters.queue || await hostLandedRun(environment as unknown as Environment, exports, parameters)),
      release: stepId => containerBudget(exports).release(instanceId, stepId),
      eventType: containerSlotEventType,
    },
    remoteGitHubCheckout: true,
    remoteCheckout: (environment, parameters) => artifactsCheckout(environment as unknown as ArtifactsEnvironment, parameters),
    slackLayout: "status-thread",
    slackToken: environment => slackToken(environment),
    // Whoever asked for a `ci ssh` run follows it; nobody else needs to hear of it.
    notificationChannels: (environment, parameters) => sshOf(parameters) ? {} : environment,
    slackCommandOutput: "failed",
    // The default image, or the CI.image a workflow asked for on its rerun: the
    // name a host deploy bound, or the digest this host built in a run. An image
    // build runs in the default image plus Docker Engine.
    container: (environment, parameters) => hostContainer(environment, parameters),
    // Only the project's commands (its plan and checks) see the push event, the operator's
    // secrets (host-secrets.ts) and, on a deploy ref with an
    // issuer configured, a short-lived Cloudflare deploy token.
    // Each secret is listed in EFFECT_CI_ENV, so `CI.env(NAME)` passes it to the commands after
    // it in one step and the CLI withholds it from every other command.
    // EFFECT_CI_IMAGE tells CI.image which host image this run is in.
    // An image build's push step alone gets a 15-minute registry push credential.
    commandEnvironment: async (environment, parameters, run) => GitHubCloudflare.runBuild(parameters) && run.stepId === `push ${GitHubCloudflare.runBuild(parameters)}`
      ? registryPushEnvironment(environment as unknown as Environment, run.exports, run.instanceId)
      // The project's own steps: its plan (`project workflow`) and each check it forks.
      : run.stepId !== "checkout"
      ? { ...await (async () => {
          // Least privilege: the command gets only the secrets it is granted (its check's steps
          // declare them); an install, a plan or another check's command gets none, and no
          // deploy token is minted for it.
          const landed = needsLanded(run.secrets) && (parameters.trigger === "remote" && parameters.event
            ? await landedEventRun(environment as unknown as Environment, run.exports, parameters)
            : await hostLandedRun(environment as unknown as Environment, run.exports, parameters));
          const { CLOUDFLARE_API_TOKEN: token, CLOUDFLARE_ACCOUNT_ID: account, ...event } = await runEnvironment(environment as unknown as Environment,
            { instanceId: run.instanceId, ...runEventOf(parameters), landed: grantsDeployToken(run.secrets) && landed }, minting(run.exports));
          return { ...event, ...(account && token ? { CLOUDFLARE_ACCOUNT_ID: account } : {}),
            ...grantedSecrets({ ...runSecrets(handedSecrets(environment), landed), ...(token ? { [deployTokenName]: token } : {}) }, run.secrets,
              isWithheld(environment as unknown as Environment)) };
        })(),
        ...plainEnvironment(environment as unknown as Environment, parameters) }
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
/** Deletes a run's approval checkpoint (a Container snapshot) with the run's own short-lived
 * Containers token. 404 (already gone) and 409 (in use, or a parent) leave it to the platform's
 * 30-day TTL, as does a host without a Containers token. */
const releaseSnapshot = async (environment: Environment, exports: unknown, instanceId: string, handle: CI.WorkspaceCheckpointHandle): Promise<void> => {
  const id = (handle.value as { readonly id?: unknown } | undefined)?.id;
  if (handle.provider !== "cloudflare-container" || typeof id !== "string" || !/^[0-9a-f-]{36}$/.test(id) ||
    !containersApiEnabled(environment)) return;
  const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${environment.EFFECT_CI_DEPLOY_ACCOUNT_ID}/containers/snapshots/${id}`, {
    method: "DELETE", headers: { authorization: `Bearer ${await imageToken(environment, exports, instanceId)}` },
  });
  console.info("[approval-checkpoint] released", { instanceId, snapshot: id, status: response.status });
};
/** The images API needs Workers Containers Write: the account's Containers token, or the run's own, revoked when it ends. */
const imageToken = (environment: Environment, exports: unknown, instanceId: string) => containersToken(environment, instanceId, minting(exports));

/** The push step's environment: where to push, and a login that expires on its own. */
const registryPushEnvironment = async (environment: Environment, exports: unknown, instanceId: string): Promise<Record<string, string>> => {
  const target = hostRegistry(environment);
  const credential = await registryCredential(target, await imageToken(environment, exports, instanceId), ["push", "pull"]);
  return { EFFECT_CI_REGISTRY_USER: credential.username, EFFECT_CI_REGISTRY_PASSWORD: credential.password,
    EFFECT_CI_REGISTRY_REPOSITORY: `${target.host}/${target.repository}` };
};

/** The images this host can run in, and how a run builds one it lacks (host-images.ts). */
const imageHost = (environment: Environment, exports: unknown, instanceId: string, parameters: GitHubCloudflare.WorkflowParameters,
  build: (required: IdentifiedImage) => Promise<void>): ImageHost => {
  const store = imageStore(exports);
  /** What the Dockerfile at `path` builds from in the run's own commit; undefined when the host can't tell. */
  const committed = async (repo: string, path: string) => {
    try {
      using artifacts = await environment.ARTIFACTS!.get(repo);
      return await committedImage(artifacts, parameters.revision, path);
    } catch (error) { console.warn("[images] content not read, so built again", { repo, path, error: String(error) }); return undefined; }
  };
  return {
    current: parameters => GitHubCloudflare.runImage(parameters as GitHubCloudflare.WorkflowParameters),
    resolve: async ({ path }) => {
      const repo = environment.ARTIFACTS && artifactsRepoName(environment, parameters.repository);
      const content = repo ? await committed(repo, path) : undefined;
      if (!repo || !content) return { name: await unreadImageName(instanceId, path) };
      const name = await imageRecordName(repo, content.key);
      const ref = boundImage(environment.EFFECT_CI_IMAGES, content.key) ?? await store.useImage(name, Date.now());
      return { name, ...(ref ? { ref } : {}), ...(content.inputs ? { inputs: content.inputs } : {}) };
    },
    // Building needs a Containers token.
    builder: containersApiEnabled(environment) ? {
      build,
      publish: async name => {
        const target = hostRegistry(environment);
        const token = await imageToken(environment, exports, instanceId);
        const ref = await pushedImage(target, name, await registryCredential(target, token, ["pull"]));
        await prepareImage(target, ref, token);
        await store.recordImage(name, ref, Date.now());
        return ref;
      },
      prune: async keep => {
        const stale = staleImages(await store.builtImages(), keep, Date.now());
        if (!stale.length) return [];
        const target = hostRegistry(environment);
        const credential = await registryCredential(target, await imageToken(environment, exports, instanceId), ["push", "pull"]);
        const usedAt = new Map(stale.map(image => [image.name, image.usedAt]));
        return deleteImages(target, [...usedAt.keys()], name => store.forgetImage(name, usedAt.get(name)!), credential);
      },
    } : undefined,
  };
};

const day = 86_400_000;

/** `ci setup`'s image (dependency-image.ts setupDependencies): its build's run, which nothing waits for. */
const setupImage = async (environment: Environment, exports: unknown, repo: string) => {
  const unable = noDependencyImages(environment, containersApiEnabled(environment));
  if (unable) return { message: `no project image, each check installs: ${unable}` };
  using artifacts = await environment.ARTIFACTS!.get(repo);
  const { remote, defaultBranch } = await artifacts.info();
  const branch = defaultBranch || "main";
  const { message, build } = await setupDependencies({ repo,
    head: async () => {
      const revision = await branchHead(environment, repo, branch);
      return /^0+$/.test(revision) ? undefined : { revision, landed: await runIndex(exports).landed!(repo, branch, revision) };
    },
    key: revision => dependencyKey(artifacts as unknown as DependencySource, revision, environment.EFFECT_CI_CLI_VERSION || "latest"),
    current: () => imageStore(exports).dependencyImage(repo) });
  if (!build) return { message };
  // Asked for by name: a rerun of setup tries a failed build again.
  const id = `${dependencyRunId(build.name, Date.now())}-setup-${Date.now().toString(36)}`;
  await effectCIWorkflow({ exports }).create({ id, params: { trigger: "remote", repository: remote, ref: `refs/heads/${branch}`, revision: build.revision,
    build: { image: build.name }, dependencyBuild: build.dependencies } as unknown as GitHubCloudflare.WorkflowParameters });
  await imageStore(exports).buildingDependencyImage(repo, { name: build.name, run: id, at: Date.now() });
  console.info("[dependencies] setup build started", { id, repo });
  return { message, instanceId: id };
};

/** The run's dependency image (dependency-image.ts), and on a landed run without one, its build: a run
 * of its own that nothing waits for. Any failure here only means the run's checks install. */
const startDependencies = async (environment: Environment, exports: unknown, parameters: GitHubCloudflare.WorkflowParameters, root: string, base?: IdentifiedImage): Promise<DependencyChoice> => {
  const repo = artifactsRepoName(environment, parameters.repository);
  const started = Date.now();
  const none = (reason: string): DependencyChoice => { console.info("[dependencies]", { repo, revision: parameters.revision, reason }); return { reason }; };
  if (!repo || !environment.ARTIFACTS) return none("this repository isn't on the host");
  if (root !== ".") return none("the project is in a subdirectory");
  const unable = noDependencyImages(environment, containersApiEnabled(environment));
  if (unable) return none(unable);
  try {
    const store = imageStore(exports);
    const landed = hostLandedRun(environment, exports, parameters), slot = dependencySlot(repo, base);
    const chosen = await chooseDependencies({ repo,
      landed: () => landed,
      limit: 20_000,
      key: () => commitDependencyKey(repo, () => environment.ARTIFACTS!.get(repo) as unknown as Promise<DependencySource & Disposable>, parameters.revision, environment.EFFECT_CI_CLI_VERSION || "latest", base),
      current: () => store.dependencyImage(slot) });
    const { build: wanted, ...choice } = chosen;
    if (choice.imageRef && !choice.older) await store.usesDependencyImage(slot);
    const build = wanted && await store.buildsDependencyImage(slot, wanted.name) ? wanted : undefined;
    if (wanted && !build && !choice.imageRef) Object.assign(choice, { reason: `the last images with its dependencies were never used, as each landing changed them${base ? " or its CI.image" : ""}; the next landing that doesn't builds one` });
    // One started before midnight UTC may still be building it.
    const building = build && await effectCIWorkflow({ exports }).get(dependencyRunId(build.name, Date.now() - day)).then(run => run.status())
      .then(({ status }) => status === "queued" || status === "running" || status === "waiting", () => false);
    if (build && !building) {
      const id = dependencyRunId(build.name, Date.now());
      // Already created today (a concurrent landing, or a failed attempt): that one stands.
      await effectCIWorkflow({ exports }).create({ id, params: { trigger: "remote", repository: parameters.repository, ref: parameters.ref,
        revision: parameters.revision, build: { image: build.name }, dependencyBuild: build.dependencies } as unknown as GitHubCloudflare.WorkflowParameters })
        .then(async () => {
          await store.buildingDependencyImage(slot, { name: build.name, run: id, at: Date.now() });
          console.info("[dependencies] build started", { id, repo });
        }).catch(error => console.info("[dependencies] build not started", { id, error: String(error) }));
    }
    console.info("[dependencies]", { repo, revision: parameters.revision, ms: Date.now() - started, image: choice.imageRef, reason: choice.reason });
    return choice;
  } catch (error) {
    console.warn("[dependencies] not resolved", { repo, error: String(error) });
    return { reason: "the host couldn't read the commit's dependencies" };
  }
};

/** The build's run: build and push the image, record it as the repository's, delete ones replaced over a day ago. */
const buildDependencies = async <A>(environment: Environment, exports: unknown, instanceId: string, step: WorkflowStep,
  parameters: GitHubCloudflare.WorkflowParameters, run: () => Promise<A>): Promise<A> => {
  const name = GitHubCloudflare.runBuild(parameters)!;
  const repo = artifactsRepoName(environment, parameters.repository)!;
  const slot = dependencySlot(repo, dependencyBuild(parameters)?.base);
  const store = imageStore(exports);
  let built: A;
  try {
    built = await run();
    const ref = await step.do("prepare the dependency image", { retries: { limit: 0, delay: "1 second" }, timeout: "15 minutes" }, async () => {
      const target = hostRegistry(environment);
      const token = await imageToken(environment, exports, instanceId);
      const pushed = await pushedImage(target, name, await registryCredential(target, token, ["pull"]));
      return prepareImage(target, pushed, token, { minutes: 12 });
    });
    await step.do("use the dependency image", () => store.setDependencyImage(slot, { name, ref, key: dependencyBuild(parameters)!.key, foundation: imageFoundation(dependencyBuild(parameters)!.base) }, Date.now()));
    console.info("[dependencies] image ready", { repo, name, ref });
  } catch (error) {
    await step.do("record the failed dependency image", () => store.failDependencyImage(slot, { name, run: instanceId, why: buildFailure(error) }));
    throw error;
  }
  // Best effort: the next build tries again.
  await step.do("delete replaced dependency images", async () => {
    try {
      const replaced = await store.replacedDependencyImages(Date.now() - day);
      if (!replaced.length) return;
      const target = hostRegistry(environment);
      const credential = await registryCredential(target, await imageToken(environment, exports, instanceId), ["push", "pull"]);
      await deleteImages(target, replaced, name => store.forgetDependencyImage(name), credential);
    } catch (error) { console.warn("[dependencies] cleanup failed", String(error)); }
  });
  return built;
};

/** The run, then revocation of any deploy token it minted, whatever the outcome. */
export class EffectCIWorkflow extends RunWorkflow {
  /** The run once: as pushed, in its CI.image, or building one. A failed one may leave the Container
   * that planned it, and a build its own. Released beside what follows: it delays no revocation. */
  async #attempt(event: Readonly<WorkflowEvent<GitHubCloudflare.WorkflowParameters>>, step: WorkflowStep, keeping: Array<Promise<unknown>>) {
    let done = false;
    // A step of its own for each check's end: a push, and /runs/<id>/events, read it there.
    const ends: Array<Promise<unknown>> = [], ended: Array<CheckEnd> = [];
    try {
      // Kept for the whole run: a host deploy meanwhile changes nothing it already started.
      const imageContents = await step.do("identify the image", () => identifyContents(this.env as unknown as Environment, event.payload, event.instanceId));
      const payload = { ...event.payload, imageContents } as unknown as GitHubCloudflare.WorkflowParameters;
      checkEnds.set(payload, end => { ended.push(end); ends.push(step.do(checkEndStep(end.check), async () => ({ ...end })).catch(error => console.warn("[check] end not recorded", String(error)))); });
      const planned: { plan?: RunPlan | undefined; readonly asked: Map<string, AskedCommand> } = { asked: new Map() };
      plans.set(payload, planned);
      attemptSteps.set(payload, step);
      const stopping: Array<Promise<unknown>> = [];
      releasing.set(payload, stopping);
      const result = markReused(await super.run({ ...event, payload }, step).catch((error: unknown) => {
        const ask = imageAsks.get(payload);
        throw ask ? new ImageAsked(ask) : error;
      }).finally(() => Promise.all([...ends, ...stopping])), ended);
      done = GitHubCloudflare.runBuild(event.payload) === undefined;
      const { plan, asked } = planned, checks = plan?.checks.flatMap(id => asked.get(id) ?? []);
      // Green, and it asked about every check it planned: a forced run, or one that left a check to another commit, didn't.
      if (plan && checks?.length === plan.checks.length) keeping.push(step.do("keep the plan", async () => {
        const environment = this.env as unknown as Environment, at = await keptBranch(environment, event.payload), image = attemptImage(event.payload);
        if (at) await imageStore(this.ctx.exports).keepPlan(at.repo, at.keep, { run: event.instanceId, commit: event.payload.revision, root: projectRoot(environment), ...(image ? { image } : {}), plan, checks });
      }).catch(error => console.warn("[answer] plan not kept", String(error))));
      const repo = artifactsRepoName(this.env as unknown as Environment, event.payload.repository), branch = event.payload.ref?.replace(/^refs\/heads\//, "");
      return repo && branch ? markReplaced(result, replacedChecks.get(payload) ?? {}, commit => landedRunId(repo, branch, commit)) : result;
    }
    finally {
      if (!done) this.ctx.waitUntil(releaseContainer(this.ctx.exports, GitHubCloudflare.runWorkspaceId(event.payload, event.instanceId), "Run over").catch(() => undefined));
    }
  }

  override async run(event: Readonly<WorkflowEvent<GitHubCloudflare.WorkflowParameters>>, steps: WorkflowStep) {
    const step = Cloudflare.spanSteps(steps, { "ci.run": event.instanceId, "ci.commit": event.payload.revision });
    let passed = false, main: string | undefined;
    /** Ends beside the run's last steps, and before anything lands: a landing takes the plan along (host-object.ts `setLanded`). */
    const keeping: Array<Promise<unknown>> = [];
    try {
      // The project's workflow may ask for its own image (CI.image), like `runs-on`:
      // it runs once more, from a fresh checkout and with its own step names, in that image.
      // A host that lacks the image builds it first, in steps of this run.
      const environment = this.env as unknown as Environment;
      // Throws on a build it doesn't recognize, before anything of the project's starts.
      if (GitHubCloudflare.runBuild(event.payload)) {
        if (!dependencyBuild(event.payload)) throw new Error("Only a dependency image is built in a run of its own");
        return await buildDependencies(environment, this.ctx.exports, event.instanceId, step, event.payload,
          () => this.#attempt(event, prefixedSteps(step, "build: "), keeping));
      }
      // Beside its first steps, which a run that wakes has done already, and before any Container starts.
      const goesOn = endsAfterUpdate(step, environment.EFFECT_CI_CLI_VERSION, () => effectCIWorkflow({ exports: this.ctx.exports }).get(event.instanceId));
      goesOn.catch(() => undefined);
      if (event.payload.trigger === "remote" && event.payload.mustRun?.ahead) startedAhead.set(event.instanceId, new Set(event.payload.mustRun.ahead));
      // Beside the steps before the plan, not after them.
      plannedAhead.set(event.instanceId, planAhead(environment, event.payload));
      const on = artifactsRepoName(environment, event.payload.repository), { ref } = event.payload;
      // For the repository list only: no run waits for it, or fails with it.
      if (on && !sshOf(event.payload)) this.ctx.waitUntil(Promise.resolve().then(() => imageStore(this.ctx.exports).startedRun(on, event.instanceId, event.timestamp.getTime()))
        .catch(error => console.warn("[runs] start not recorded", String(error))));
      if (on && ref && !sshOf(event.payload) && ref === await defaultRef(environment, event.payload)) {
        main = ref;
        // Any run there, by hand or on a schedule too, may ship. `startLandedRun` already said so for its own.
        await step.do("a run of the default branch starts", async () => { await imageStore(this.ctx.exports).startPlan(on, ref, event.instanceId); });
      }
      const build = async (required: IdentifiedImage) => {
        await this.#attempt({ ...event, payload: { ...event.payload, build: required } as unknown as GitHubCloudflare.WorkflowParameters },
          prefixedSteps(step, `build ${required.image}:`), keeping);
      };
      const root = projectSelection(event.payload)?.root ?? environment.EFFECT_CI_PROJECT_ROOT ?? ".";
      // Before any Container starts: they start from the project's dependency image when it has one.
      const choose = (name: string, base?: IdentifiedImage) => step.do(name, { retries: { limit: 0, delay: "1 second" }, timeout: "1 minute" },
        async () => {
          const { key, made, imageRef, reason } = await startDependencies(environment, this.ctx.exports, event.payload, root, base);
          return { ...(key ? { key, made } : {}), ...(imageRef ? { imageRef } : {}), ...(reason ? { reason } : {}) };
        }).catch((): DependencyChoice => { console.warn("[dependencies]", { revision: event.payload.revision, reason: tooSlow }); return { reason: tooSlow }; });
      // The push chose already, for the Containers it started. With no image it's asked again: one may be ready by now.
      const chosen = event.payload.trigger === "remote" ? event.payload.mustRun?.dependencies as DependencyChoice | undefined : undefined;
      const dependencies = chosen ?? await choose("dependencies");
      await goesOn;
      const { imageRef } = dependencies;
      const started = { ...event, payload: { ...event.payload, checked: undefined, replaced: undefined, ...(imageRef ? { imageRef } : {}), dependencies } } as unknown as typeof event;
      const result = await inRequiredImage(imageHost(environment, this.ctx.exports, event.instanceId, event.payload, build), started, step, root,
        (event, image) => this.#attempt(event as Readonly<WorkflowEvent<GitHubCloudflare.WorkflowParameters>>, image ? prefixedSteps(step, `${image}:`) : step, keeping),
        // An image whose content wasn't readable has a name of this run alone: no later run could use one built on it.
        async (needed): Promise<DependencyChoice> => needed.name === await unreadImageName(event.instanceId, needed.path) ? { reason: "the host couldn't read its CI.image's files" }
          : choose(`${needed.image}: dependencies`, needed));
      passed = true;
      return result;
    }
    finally {
      plannedAhead.delete(event.instanceId);
      // Started by the push, and no check of this run ended with it: replaced, planned otherwise, or failed first.
      for (const stepId of startedAhead.get(event.instanceId) ?? []) this.ctx.waitUntil(releaseCheck(this.ctx.exports, event.payload, event.instanceId, stepId));
      startedAhead.delete(event.instanceId);
      const environment = this.env as unknown as Environment;
      // A merge-queue run ended, passed or not: its queue moves on now rather than on its next alarm.
      // One that passed says so once its credentials are revoked; its instance reads complete only after it returns.
      const queue = event.payload.trigger === "remote" ? (event.payload.queue as { readonly base?: unknown } | undefined)?.base : undefined;
      const repo = artifactsRepoName(environment, event.payload.repository);
      const store = imageStore(this.ctx.exports), queued = event.payload.trigger === "remote" ? event.payload.queue : undefined;
      // Asked beside each other, so a run with neither ends without a step for them. No answer counts as yes.
      const [minted, pending] = await Promise.all([
        deployCredentialsEnabled(environment) && store.minted(event.instanceId).catch(() => true),
        !!repo && !!queued && store.pendingMerge(repo, event.payload.revision).then(merge => !!merge, () => true),
        ...keeping]);
      // Never lost for good: whoever asks whether it still goes asks its instance too.
      if (repo && main) await store.endPlan(repo, main, event.instanceId).catch(error => console.warn("[answer] end not recorded", String(error)));
      await settleRun({
        passed,
        revoke: async () => {
          if (minted)
            await step.do("revoke deploy credentials", { retries: { limit: 5, delay: "5 seconds", backoff: "exponential" } },
              async () => {
                const revoked = await revokeRunCredentials(environment, event.instanceId);
                await store.revoked(event.instanceId);
                return revoked;
              });
        },
        // A plain git push the host took back off the default branch lands now that it passed. Only its
        // MergeQueue run lands it: any other run of the commit checked another event.
        land: async () => {
          if (repo && pending) {
            const run = { queue: queued };
            await step.do("land pending merge", () => landPendingMerge(environment, runIndex(this.ctx.exports), repo, event.payload.revision,
              effectCIWorkflow({ exports: this.ctx.exports }) as unknown as Parameters<typeof landPendingMerge>[4], run, answered(environment, this.ctx.exports, undefined, work => this.ctx.waitUntil(work))));
          }
        },
        nudge: async passed => {
          if (repo && typeof queue === "string")
            await nudgeQueue((this.ctx.exports as unknown as { Branch: DurableObjectNamespace<Branch> }).Branch, repo, queue, passed ? event.instanceId : undefined)
              .catch(error => console.warn("[merge-queue] nudge failed", { repo, queue, error: String(error) }));
        },
      });
    }
  }
}

