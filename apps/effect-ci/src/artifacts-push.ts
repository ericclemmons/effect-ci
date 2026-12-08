import type { RemoteWorkflowParameters, WorkflowParameters } from "@effect-ci-testbed/github-cloudflare";
import { artifactsCheckoutRepository } from "../../../packages/cloudflare/src/git-checkout-proxy.ts";

export interface ArtifactsEnvironment {
  readonly ARTIFACTS?: Artifacts;
  readonly EFFECT_CI_ARTIFACTS_NAMESPACE?: string;
  readonly EFFECT_CI_CLI_VERSION?: string;
  readonly EFFECT_CI_WORKSPACE_IMAGE?: string;
  readonly EFFECT_CI_INSTANCE_TYPE?: string;
  readonly EFFECT_CI_PROJECT_ROOT?: string;
}

/** Which run answers a pushed commit. Only passing runs are reused; a failed
 * commit pushed again gets a new attempt. */
export interface RunIndex {
  runFor(repo: string, revision: string): Promise<string | undefined>;
  setRunFor(repo: string, revision: string, instanceId: string): Promise<void>;
  passedRun(repo: string, key: string): Promise<string | undefined>;
  recordPassed(repo: string, key: string, instanceId: string): Promise<void>;
}

/** Same files, same toolchain, same result: the tree carries the project's
 * workflow and lockfile, the host settings carry the toolchain. */
export const passedRunKey = (environment: ArtifactsEnvironment, tree: string): string =>
  [tree, environment.EFFECT_CI_CLI_VERSION ?? "", environment.EFFECT_CI_WORKSPACE_IMAGE ?? "",
    environment.EFFECT_CI_INSTANCE_TYPE ?? "", environment.EFFECT_CI_PROJECT_ROOT ?? ""].join(":");

/** The commit's root tree, read through the binding without a checkout. */
export const artifactsTree = async (binding: Artifacts, repo: string, revision: string): Promise<string | undefined> => {
  try {
    using artifacts = await binding.get(repo);
    return (await artifacts.readCommit(revision))?.treeHash;
  } catch { return undefined; }
};

/** The Artifacts repository name of a run's checkout remote in this host's namespace. */
export const artifactsRepoName = (environment: ArtifactsEnvironment, repository: string): string | undefined => {
  const remote = artifactsCheckoutRepository(repository);
  const [, namespace, name] = remote?.path.match(/^git\/([^/]+)\/(.+)\.git$/) ?? [];
  return name && namespace === environment.EFFECT_CI_ARTIFACTS_NAMESPACE ? name : undefined;
};

/** Where `effect-ci push` creates repositories. The host's own Workflow event
 * subscription covers every repository in the namespace: no per-repo setup. */
export const artifactsCapability = (environment: ArtifactsEnvironment) =>
  environment.ARTIFACTS && environment.EFFECT_CI_ARTIFACTS_NAMESPACE
    ? { namespace: environment.EFFECT_CI_ARTIFACTS_NAMESPACE, events: "workflow" as const } : undefined;

/** Workflow `events` deliver this without the queue envelope's `metadata`
 * (no account ID), so the remote URL comes from the Artifacts binding. */
interface PushedEvent {
  readonly type: "cf.artifacts.repo.pushed";
  readonly source: { readonly namespace: string; readonly repoName: string };
  readonly payload: { readonly ref: string; readonly after: string };
}

const sha = /^[a-f0-9]{40}$/;
const zero = "0".repeat(40);

const pushedEvent = (body: unknown): PushedEvent | undefined => {
  const event = (typeof body === "string" ? JSON.parse(body) : body) as Partial<PushedEvent> | undefined;
  if (event?.type !== "cf.artifacts.repo.pushed") return undefined;
  const { source, payload } = event;
  if (typeof source?.namespace !== "string" || typeof source.repoName !== "string" ||
      typeof payload?.ref !== "string" ||
      typeof payload.after !== "string" || !sha.test(payload.after) || payload.after === zero) return undefined;
  return event as PushedEvent;
};

/** Same commit, same run: redelivered events and pushes to several branches
 * reuse one Workflow instance. `effect-ci push` derives the same ID, so a CLI
 * start and the push event's dispatch never run the same commit twice. */
export const artifactsRunId = (repo: string, revision: string): string =>
  `artifacts-${repo.replace(/[^A-Za-z0-9_-]/g, "-").slice(0, 48)}-${revision}`;

/** The repository's remote and the commit at `ref`, read through the binding.
 * `log` is asked for the full ref, then the branch name. */
const repositoryAt = async (binding: Artifacts, repo: string, ref: string) => {
  using artifacts = await binding.get(repo);
  const remote = (await artifacts.info()).remote;
  let head: string | undefined;
  for (const candidate of [ref, ref.replace(/^refs\/heads\//, "")]) {
    head = await artifacts.log({ ref: candidate, limit: 1 }).then(commits => commits[0]?.hash, () => undefined);
    if (head) break;
  }
  return { remote, head };
};

type RunStart = { readonly instanceId: string; readonly started: boolean; readonly reused?: true } | { readonly retry: true };

/** undefined: no such run. "unknown": it exists, but its status could not be read. */
const runState = async (workflow: Workflow<WorkflowParameters>, id: string): Promise<string | undefined> => {
  let instance: WorkflowInstance;
  try { instance = await workflow.get(id); } catch { return undefined; }
  try { return (await instance.status()).status; } catch { return "unknown"; }
};

/** The run for one pushed commit. In order: the commit's run unless it failed,
 * a passing run of the same tree (a merge, rebase or squash of a checked branch),
 * or a new run. A failed or stopped run is never reused. */
const startRun = async (
  workflow: Workflow<WorkflowParameters>, repository: string, repo: string, ref: string, revision: string,
  reuse?: { readonly index: RunIndex; readonly key?: string },
): Promise<RunStart> => {
  const params: RemoteWorkflowParameters = { trigger: "remote", repository, ref, revision };
  const own = artifactsRunId(repo, revision);
  const current = (await reuse?.index.runFor(repo, revision).catch(() => undefined)) ?? own;
  const state = await runState(workflow, current);
  const failed = state === "errored" || state === "terminated";
  if (state && !(failed && reuse)) return { instanceId: current, started: false };
  if (!state && reuse?.key) {
    const passed = await reuse.index.passedRun(repo, reuse.key).catch(() => undefined);
    if (passed && await runState(workflow, passed) === "complete") {
      await reuse.index.setRunFor(repo, revision, passed);
      console.info("[artifacts-run] same tree passed", { revision, passed });
      return { instanceId: passed, started: false, reused: true };
    }
  }
  const id = failed ? `${own}-${Date.now().toString(36)}` : current;
  // Point the commit at its new attempt first, so a concurrent start finds it.
  if (id !== own) await reuse?.index.setRunFor(repo, revision, id);
  try {
    await workflow.create({ id, params });
    console.info("[artifacts-run]", { id, ref });
    return { instanceId: id, started: true };
  } catch (error) {
    // An existing instance means another start won.
    if (await runState(workflow, id)) return { instanceId: id, started: false };
    console.error("[artifacts-run] start failed", { id, error: String(error) });
    return { retry: true };
  }
};

/** Workflow `events` delivery: the dispatcher instance Artifacts starts for each
 * push maps the event to the commit's run. Returns the run ID, or why it was skipped. */
export async function dispatchArtifactsPush(
  body: unknown,
  environment: ArtifactsEnvironment,
  workflow: Workflow<WorkflowParameters>,
  index?: RunIndex,
): Promise<{ readonly instanceId: string; readonly started: boolean } | { readonly skipped: string }> {
  let event: PushedEvent | undefined;
  try { event = pushedEvent(body); } catch { event = undefined; }
  if (!event) return { skipped: "not a push to a branch commit" };
  if (event.source.namespace !== environment.EFFECT_CI_ARTIFACTS_NAMESPACE) return { skipped: "another namespace" };
  if (event.payload.ref.startsWith("refs/effect-ci/")) return { skipped: "internal ref" };
  if (!environment.ARTIFACTS) return { skipped: "no Artifacts binding" };
  const { remote: repository } = await repositoryAt(environment.ARTIFACTS, event.source.repoName, event.payload.ref);
  if (!artifactsCheckoutRepository(repository)) return { skipped: "unsupported remote" };
  const tree = index ? await artifactsTree(environment.ARTIFACTS, event.source.repoName, event.payload.after) : undefined;
  const result = await startRun(workflow, repository, event.source.repoName, event.payload.ref, event.payload.after,
    index ? { index, ...(tree ? { key: passedRunKey(environment, tree) } : {}) } : undefined);
  if ("retry" in result) throw Error(`Could not start the run for ${event.payload.after}`);
  return { instanceId: result.instanceId, started: result.started };
}

/** `POST /artifacts/runs` `{ repo, ref, revision }`: `effect-ci push` starts its
 * run without waiting for the `pushed` event, which a new subscription can drop.
 * The ref must already point at the revision in the host's namespace. */
export async function startArtifactsRun(
  request: Request,
  token: string | undefined,
  environment: ArtifactsEnvironment,
  workflow: Workflow<WorkflowParameters>,
  index?: RunIndex,
): Promise<Response> {
  if (token === undefined || request.headers.get("authorization") !== `Bearer ${token}`)
    return new Response("Unauthorized", { status: 401 });
  if (!environment.ARTIFACTS || !environment.EFFECT_CI_ARTIFACTS_NAMESPACE)
    return new Response("This host does not accept Artifacts pushes", { status: 404 });
  const input = await request.json().catch(() => undefined) as { repo?: unknown; ref?: unknown; revision?: unknown } | undefined;
  const { repo, ref, revision } = input ?? {};
  if (typeof repo !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/.test(repo) ||
      typeof ref !== "string" || !/^refs\/heads\/[^\s]{1,200}$/.test(ref) ||
      typeof revision !== "string" || !sha.test(revision) || revision === zero)
    return new Response("Expected { repo, ref: refs/heads/<branch>, revision: <40-character SHA> }", { status: 400 });
  let repository: string;
  let head: string | undefined;
  try {
    ({ remote: repository, head } = await repositoryAt(environment.ARTIFACTS, repo, ref));
  } catch {
    return new Response(`Artifacts repository ${repo} not found`, { status: 404 });
  }
  if (head !== revision) return new Response(`${ref} is at ${head ?? "no commit"}, not ${revision}`, { status: 409 });
  if (!artifactsCheckoutRepository(repository)) return new Response("Unsupported Artifacts remote", { status: 400 });
  const tree = index ? await artifactsTree(environment.ARTIFACTS, repo, revision) : undefined;
  const result = await startRun(workflow, repository, repo, ref, revision,
    index ? { index, ...(tree ? { key: passedRunKey(environment, tree) } : {}) } : undefined);
  if ("retry" in result) return new Response("Could not start the run; try again", { status: 503 });
  return Response.json({ instanceId: result.instanceId, ...(result.reused ? { reused: true } : {}) },
    { status: result.started ? 201 : 200 });
}

/** Mint a short-lived read token for this run's repository, revoke it after checkout.
 * The token reaches only the host Git proxy, never the workspace. */
export const artifactsCheckout = (environment: ArtifactsEnvironment, parameters: WorkflowParameters) => {
  const name = artifactsRepoName(environment, parameters.repository);
  const binding = environment.ARTIFACTS;
  if (!name || !binding) return undefined;
  return async (checkout: (token: string | undefined) => Promise<void>) => {
    using repo = await binding.get(name);
    const token = await repo.createToken("read", 600);
    try { await checkout(token.plaintext); }
    finally { await repo.revokeToken(token.plaintext).catch(() => false); }
  };
};
