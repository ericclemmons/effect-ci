import type { GitPackCache, MainBase } from "@effect-ci/cloudflare/git-checkout-proxy";
import { artifactsRunId, landedRunId, queueRunId } from "./run-ids.ts";
export { artifactsRunId, hostRunId, landedRunId, queueRunId } from "./run-ids.ts";
import { answering } from "./answering.ts";
import { MissingObject, readObject } from "./read-object.ts";
import type { Calls } from "./timed-calls.ts";
import type { AnsweredCheck } from "./run-steps.ts";
import type { RemoteWorkflowParameters, WorkflowParameters } from "@effect-ci/github-cloudflare";
import { artifactsTree } from "../../../packages/cloudflare/src/branch-supersede.ts";
import { artifactsCheckoutRepository } from "../../../packages/cloudflare/src/git-checkout-proxy.ts";

export interface ArtifactsEnvironment {
  readonly ARTIFACTS?: Artifacts;
  readonly EFFECT_CI_ARTIFACTS_NAMESPACE?: string;
  readonly EFFECT_CI_CLI_VERSION?: string;
  readonly EFFECT_CI_WORKSPACE_IMAGE?: string;
  readonly EFFECT_CI_INSTANCE_TYPE?: string;
  readonly EFFECT_CI_PROJECT_ROOT?: string;
}

/** Which run answers a pushed commit. A failed commit pushed again gets a new attempt.
 * Another commit never borrows its run, even with the same files: a workflow's steps can depend on anything
 * (the ref, the event, the date). A branch's commit starts none when every check would be reused (kept-plan.ts). */
export interface RunIndex {
  /** `key` is a commit (its push run), `queueRunKey(commit)` (its MergeQueue run), `pushedBranchKey(commit)`, `answeredKey(ref, commit)` or `pushedTreeKey(tree)`. */
  runFor(repo: string, key: string): Promise<string | undefined>;
  setRunFor(repo: string, key: string, instanceId: string): Promise<void>;
  /** Gated branches: each move the host itself made (`before` → `after`), so that move's own pushed
   * event is not gated again. A move, not a commit: the commit a take-back returns to may still have
   * a raw push of its own waiting to be gated. */
  recordHostMove?(repo: string, branch: string, before: string, after: string): Promise<void>;
  forgetHostMove?(repo: string, branch: string, before: string, after: string): Promise<void>;
  takeHostMove?(repo: string, branch: string, before: string, after: string): Promise<boolean>;
  /** A raw push the host took back off a gated branch: land it when its MergeQueue run passes. */
  setPendingMerge?(repo: string, revision: string, merge: PendingMerge): Promise<void>;
  pendingMerge?(repo: string, revision: string): Promise<PendingMerge | undefined>;
  takePendingMerge?(repo: string, revision: string): Promise<PendingMerge | undefined>;
  /** Commits the host itself landed on `branch`, after their MergeQueue run passed, or at once where the branch has no queue (`CI.mergeQueue`). Only these
   * run as the branch with its deploy token and its receipt namespace. */
  landed?(repo: string, branch: string, revision: string): Promise<boolean>;
  /** `first`: before any check of it ran, on a branch without a queue. */
  setLanded?(repo: string, branch: string, revision: string, first?: boolean): Promise<void>;
  landedFirst?(repo: string, branch: string, revision: string): Promise<boolean>;
  /** The last of them, newest first. */
  landings?(repo: string, branch: string): Promise<ReadonlyArray<string>>;
  /** The earlier run that answered a commit, by the id its own run would have had (`artifactsRunId`, `queueRunId`, `landedRunId`). */
  answeredBy?(run: string): Promise<AnsweredBy | undefined>;
  setAnswered?(run: string, by: AnsweredBy): Promise<void>;
  /** A run of the default branch starts: nothing answers that branch's next commit until the last one started is green. */
  startPlan?(repo: string, ref: string, run: string): Promise<void>;
  /** The host's budget (spend.ts): `refused` once it is used, and then nothing new starts. A commit
   * already in the merge queue still lands, and what landed still deploys: only what asks for a run asks this. */
  budgetNotice?(): Promise<BudgetNotice>;
}
/** A green run, and its commit. */
export interface AnsweredBy { readonly run: string; readonly commit: string; /** Why the push started no run, unless it is `nothingChanged`. */ readonly why?: string;
  /** Only the commit id changed since `commit`: `why` says so. */ readonly sameFiles?: true 
  /** This commit's own checks, when `run` had others: main's, which may deploy too. */ readonly checks?: ReadonlyArray<string>;
  /** Each check of this commit, and the pass that answered it. Said to the pusher, not kept. */ readonly reused?: ReadonlyArray<AnsweredCheck>;
  /** Those this event has nothing for: `ship: skipped, only on main`. */ readonly skipped?: ReadonlyArray<string>;
  /** The run page the pusher's line links to: the one every reused pass ran in, while it is there. None when they ran in different runs. */ readonly link?: string }
export const nothingChanged = "checks passed, nothing they read changed", passedInQueue = "already passed in the queue";
/** `⚡ lint: reused from 7ffcb8d: inputs unchanged`. */
export const reusedLine = ({ check, commit, why }: { readonly check: string; readonly commit?: string | undefined; readonly why?: string | undefined }) =>
  `⚡ ${check}: reused${commit ? ` from ${commit.slice(0, 7)}` : ""}${why ? `: ${why}` : ""}`.replace(/[\r\n]+/g, " ");
/** Below a check's own line. */
export const noteLines = (notes: ReadonlyArray<string> = []): ReadonlyArray<string> => notes.map(note => `  ⚠ ${note}`.replace(/[\r\n]+/g, " "));
/** What a push hears about a commit an earlier run answered: a line for each check, then the commit's own. `said`: lines it heard already. */
export const answeredLines = (label: string, { reused = [], skipped = [], why }: Pick<AnsweredBy, "reused" | "skipped" | "why">, after = "", said: ReadonlyArray<string> = []): ReadonlyArray<string> => {
  const passed = !reused.length ? why ?? nothingChanged : why?.startsWith("already passed") ? why : ["checks passed", ...skipped].join("; ");
  return [...reused.flatMap(check => said.includes(reusedLine(check)) ? [] : [reusedLine(check), ...noteLines(check.notes)]), `✓ ${label}: ${passed}${after}`];
};
export interface BudgetNotice { readonly refused?: string; readonly lines: ReadonlyArray<string> }
/** Why no run may start now. A host that can't tell doesn't stop work. */
export const refusedByBudget = async (index: Pick<RunIndex, "budgetNotice"> | undefined): Promise<BudgetNotice> =>
  await index?.budgetNotice?.().catch(error => { console.warn("[budget] not read", String(error)); return undefined; }) ?? { lines: [] };

export interface PendingMerge { readonly branch: string; readonly base: string }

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
    ? { namespace: environment.EFFECT_CI_ARTIFACTS_NAMESPACE, events: "workflow" as const, git: true as const } : undefined;

/** Workflow `events` deliver this without the queue envelope's `metadata`
 * (no account ID), so the remote URL comes from the Artifacts binding. */
interface PushedEvent {
  readonly type: "cf.artifacts.repo.pushed";
  readonly source: { readonly namespace: string; readonly repoName: string };
  readonly payload: { readonly ref: string; readonly before?: string; readonly after: string };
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

/** The repository, branch ref and commit a push event moved, when it is a push to a branch in this host's namespace. */
export const pushedBranch = (body: unknown, environment: ArtifactsEnvironment) => {
  let event: PushedEvent | undefined;
  try { event = pushedEvent(body); } catch { return undefined; }
  if (!event || event.source.namespace !== environment.EFFECT_CI_ARTIFACTS_NAMESPACE || !event.payload.ref.startsWith("refs/heads/")) return undefined;
  return { repo: event.source.repoName, ref: event.payload.ref, after: event.payload.after };
};

/** The run index key of a commit's MergeQueue run for `branch` (its retries). */
export const queueRunKey = (branch: string, revision: string) => `queue/${branch}/${revision}`;

/** The run index key of `branch`'s own run of a commit it landed, when that was run again (run-again.ts). */
export const landedRunKey = (branch: string, revision: string) => `landed/${branch}/${revision}`;

/** The run index key of the branch a commit's push run runs as. */
const pushedBranchKey = (revision: string) => `branch/${revision}`;
/** The branch the host ran `revision`'s push on, and its runs. Never one that `POST /runs` started: its ref is the caller's. */
export const pushedRuns = async (index: RunIndex, repo: string, revision: string) => {
  const [branch, again] = await Promise.all([index.runFor(repo, pushedBranchKey(revision)), index.runFor(repo, revision)]);
  // The last: where it landed there through the host.
  return branch ? { branch, runs: [artifactsRunId(repo, revision), ...(again ? [again] : []), landedRunId(repo, branch, revision)] } : undefined;
};

/** The run index key of the last commit with these files whose branch push the host ran. */
const pushedTreeKey = (tree: string) => `tree/${tree}`;
/** Await it before the push ends: other requests may wait for the same read. */
const treeOf = (environment: ArtifactsEnvironment, repo: string, revision: string) => artifactsTree(environment.ARTIFACTS!, repo, revision).catch(() => undefined);
/** The host started a run for a push of `revision` to a branch, not the default one, or an earlier run answered it. Best effort: without it the queue runs a squash of it again. */
const pushedTree = async (index: RunIndex | undefined, repo: string, revision: string, asked: Promise<string | undefined>) => {
  const tree = await asked;
  if (tree) await index?.setRunFor(repo, pushedTreeKey(tree), revision).catch(() => undefined);
};
/** The run index key of the run that answered a push of `revision` to this branch: on another one the commit may have another step to run. */
const answeredKey = (ref: string, revision: string) => `answered/${revision}/${ref}`;
/** `run`, an earlier one, answered this push to a branch: the queue finds the branch's passes by it all the same. */
const answeredPush = async (environment: ArtifactsEnvironment, index: RunIndex | undefined, repo: string, ref: string, revision: string, main: string, run: string) => {
  await Promise.all([index?.setRunFor(repo, answeredKey(ref, revision), run).catch(() => undefined), index?.setRunFor(repo, pushedBranchKey(revision), ref.slice("refs/heads/".length)).catch(() => undefined),
    ref === `refs/heads/${main}` ? undefined : pushedTree(index, repo, revision, treeOf(environment, repo, revision))]);
};
/** The run index key of the commit that was pushed, when the queue rebased it as this one. */
const rebasedKey = (revision: string) => `rebased/${revision}`;
/** The queue rebased `after` as `built`: `pushedRunsLike` finds `after`'s runs by it. Best effort, as `pushedTree`. */
export const rebased = async (index: RunIndex, repo: string, after: string, built: string) => { if (built !== after) await index.setRunFor(repo, rebasedKey(built), after).catch(() => undefined); };
/** `pushedRuns` of a commit in the queue, or, when it was never pushed to a branch (`ci merge` squashes one into a new commit), of the last one
 * with the very same files that was. Rebased, as main moved: of the commit it was before. This only finds a commit: its passes are held to the same rules (`pushedResult`). */
export const pushedRunsLike = async (environment: ArtifactsEnvironment, index: RunIndex, repo: string, built: string) => {
  const revision = await index.runFor(repo, rebasedKey(built)) ?? built, own = await pushedRuns(index, repo, revision);
  if (own) return own;
  const tree = await treeOf(environment, repo, revision), like = tree && await index.runFor(repo, pushedTreeKey(tree));
  return like ? await pushedRuns(index, repo, like) : undefined;
};

/** Keeps the Worker alive for work that nobody waits for (`ctx.waitUntil`). */
export type Later = (work: Promise<unknown>) => void;

/** The repository's remote and the commit at `ref`, read through the binding.
 * `log` is asked for the full ref and the branch name: the full ref's answer counts first. */
export const repositoryAt = (binding: Artifacts, repo: string, ref: string) => answering("repository", async () => {
  using artifacts = await binding.get(repo);
  const [{ remote, defaultBranch }, ...heads] = await Promise.all([artifacts.info(), ...[...new Set([ref, ref.replace(/^refs\/heads\//, "")])].map(ref =>
    artifacts.log({ ref, limit: 1 }).then(commits => commits[0]?.hash, () => undefined))]);
  return { remote, head: heads.find(Boolean), defaultBranch };
});

/** The commit `branch` is at in Artifacts, or all zeros when it does not exist yet. */
export const branchHead = async (environment: ArtifactsEnvironment, repo: string, branch: string) =>
  (await repositoryAt(environment.ARTIFACTS!, repo, `refs/heads/${branch}`)).head ?? zero;

/** `output` is the finished run's result, when it passed: the caller needs nothing else. */
type RunStart = { readonly instanceId: string; readonly started: boolean; readonly output?: unknown } | { readonly retry: true };

/** undefined: no such run. "unknown": it exists, but its status could not be read. */
const runStatus = async (workflow: Workflow<WorkflowParameters>, id: string): Promise<{ readonly status: string; readonly output?: unknown } | undefined> => {
  let instance: WorkflowInstance;
  try { instance = await workflow.get(id); } catch { return undefined; }
  try { return await instance.status(); } catch { return { status: "unknown" }; }
};
export const runState = async (workflow: Workflow<WorkflowParameters>, id: string) => (await runStatus(workflow, id))?.status;
const passedOutput = (status: { readonly status: string; readonly output?: unknown } | undefined) =>
  status?.status === "complete" && status.output !== undefined ? { output: status.output } : {};

/** What answers this commit now: its own first run, or the attempt or passing
 * run the index points it at. The two lookups run together. */
const existingRun = async (workflow: Workflow<WorkflowParameters>, repo: string, revision: string, index?: RunIndex,
  /** The branch whose merge queue it is in. */ queue?: string) => {
  const own = queue === undefined ? artifactsRunId(repo, revision) : queueRunId(repo, queue, revision);
  const key = queue === undefined ? revision : queueRunKey(queue, revision);
  const [alias, ownStatus] = await Promise.all([index?.runFor(repo, key).catch(() => undefined), runStatus(workflow, own)]);
  const status = alias && alias !== own ? await runStatus(workflow, alias) : ownStatus;
  return { own, key, current: alias ?? own, state: status?.status, finished: passedOutput(status) };
};
type ExistingRun = Awaited<ReturnType<typeof existingRun>>;

/** Creates a run, and starts the Containers its push knows it needs beside it, not after it. */
const createRun = async (workflow: Workflow<WorkflowParameters>, run: { readonly id: string; readonly params: RemoteWorkflowParameters }, earlier: Asked | undefined, based?: Promise<unknown>) => {
  const created = workflow.create(run);
  // It may have failed because another start won: only a run that isn't there has no use for them.
  earlier?.startAhead?.(run.id, { comes: created.then(() => true, () => runState(workflow, run.id).then(Boolean, () => true)), based });
  await created;
};

/** The run for one pushed commit: the commit's run unless it failed, or a new run.
 * A failed or stopped run is never reused. */
const startRun = async (
  workflow: Workflow<WorkflowParameters>, repository: string, ref: string, revision: string,
  existing: ExistingRun, repo: string, index: RunIndex | undefined, earlier: Asked | undefined, extra: Pick<RemoteWorkflowParameters, "queue"> = {},
): Promise<RunStart> => {
  const params: RemoteWorkflowParameters = { trigger: "remote", repository, ref, revision, ...extra, ...mustRun(earlier) };
  const { own, current, state, finished } = existing;
  const failed = state === "errored" || state === "terminated";
  if (state && !(failed && index)) return { instanceId: current, started: false, ...finished };
  const id = failed ? `${own}-${Date.now().toString(36)}` : current;
  // Point the commit at its new attempt first, so a concurrent start finds it.
  if (id !== own) await index?.setRunFor(repo, existing.key, id);
  // Best effort: without it, the merge queue runs the commit's checks again.
  if (!extra.queue && ref.startsWith("refs/heads/")) await index?.setRunFor(repo, pushedBranchKey(revision), ref.slice("refs/heads/".length)).catch(() => undefined);
  try {
    await createRun(workflow, { id, params }, earlier, prefetchRunCheckout(repository, repo, revision));
    console.info("[artifacts-run]", { id, ref });
    return { instanceId: id, started: true };
  } catch (error) {
    // An existing instance means another start won.
    if (await runState(workflow, id)) return { instanceId: id, started: false };
    console.error("[artifacts-run] start failed", { id, error: String(error) });
    return { retry: true };
  }
};

/** A GitPackStore Object's RPC methods (packages/cloudflare/src/git-pack-store.ts). */
interface PackStub {
  take(): Promise<Uint8Array | undefined>;
  put(pack: Uint8Array): Promise<void>;
  release(): Promise<void>;
  has(): Promise<boolean>;
  pin(): Promise<void>;
  unpin(after: number): Promise<void>;
  swapBase(commit: string): Promise<string | undefined>;
  base(): Promise<MainBase | undefined>;
  after(kind: "landed" | "pushed", base: string, commit: string, distance: number): Promise<void>;
}

/** `cloudflare:workers`, as an untyped module: its full types make `.then` infinitely circular (TS5115). */
const workersModule = (): Promise<unknown> => import("cloudflare:workers");

/** A replaced main base stays this long: checks already reading it as their baseline finish. */
const unpinnedBase = 10 * 60_000;

/** With the GitPackStore and `ask`, which reads `repo` from Artifacts: `work`, best effort, past the response.
 * Its read token is made when it first asks: most of the time everything is stored already. */
const withPacks = (label: string, repo: string, work: (packs: (name: string) => PackStub, artifacts: ArtifactsRepo, ask: Ask) => Promise<void>): Promise<void> => {
  const started = Date.now();
  const running = (async () => {
    const workers = await (workersModule() as Promise<{ readonly exports?: unknown; readonly env?: unknown }>).catch(() => undefined);
    // A plain stub type: DurableObjectNamespace<GitPackStore>'s RPC types are infinitely circular (TS5115).
    const packs = (workers?.exports as unknown as { readonly GitPackStore?: { getByName(name: string): PackStub } } | undefined)?.GitPackStore;
    const binding = (workers?.env as ArtifactsEnvironment | undefined)?.ARTIFACTS;
    if (!packs || !binding) return;
    using artifacts = await binding.get(repo);
    let token: ReturnType<ArtifactsRepo["createToken"]> | undefined;
    const signIn = () => token ??= artifacts.createToken("read", 120);
    const ask = Object.assign(async (request: Request) => {
      const signed = new Request(request);
      signed.headers.set("authorization", `Bearer ${(await signIn()).plaintext}`);
      return fetch(signed);
    }, { soon: () => void signIn().catch(() => undefined) });
    await work(name => packs.getByName(name), artifacts, ask);
    console.info(label, { ms: Date.now() - started });
  })().catch(error => console.warn(label, "failed", String(error)));
  (workersModule() as Promise<{ waitUntil(promise: Promise<unknown>): void }>).then(workers => workers.waitUntil(running), () => undefined);
  return running;
};

type ArtifactsRepo = Awaited<ReturnType<Artifacts["get"]>>;
/** A signed-in request to Artifacts. `soon`: it is about to ask, so its token is made now. */
type Ask = ((request: Request) => Promise<Response>) & { readonly soon: () => void };

/** The Object that remembers which commit's pack is `repository`'s base, and what is known to come after it. */
const mainBase = (packs: (name: string) => PackStub, repository: string) => packs(`${repository}:main-base`);

const packCache = (packs: (name: string) => PackStub): GitPackCache => ({
  take: key => packs(key).take(),
  put: async (key, pack) => { await packs(key).put(pack); },
  release: async key => { await packs(key).release(); },
  has: key => packs(key).has(),
  base: repository => mainBase(packs, repository).base(),
  pushed: (repository, base, commit, distance) => mainBase(packs, repository).after("pushed", base, commit, distance),
});

/** Up to 20 first parents of `revision`, nearest first (a checkout's baseline), each read only when it is asked for. */
export async function* firstParents(artifacts: Pick<ArtifactsRepo, "readCommit">, revision: string): AsyncGenerator<string> {
  for (let hash = revision, back = 0; back < 20; back++) {
    const parent = (await artifacts.readCommit(hash).catch(() => null))?.parents[0];
    if (!parent) return;
    yield hash = parent;
  }
}

/** A started run's commit, filled into the GitPackStore now, before its Workflow even starts its
 * plan's Container: the checks' checkouts read it (~0.5 s) instead of Artifacts (3.2-4.5 s cold).
 * From main's pinned base (or another stored ancestor): only the commits after it, so a push
 * pulls 32-636 KiB, not the 16 MB pack. Best effort: a checkout that misses fetches for itself.
 * Done once that ancestor is known, and remembered for the checks (GitPackStore): they needn't look for it too. */
const prefetchRunCheckout = (repository: string, repo: string, revision: string): Promise<void> => new Promise(based =>
  void withPacks(`[push-prefetch] ${revision.slice(0, 12)}`, repo, async (packs, artifacts, ask) => {
    // The checks ask ~0.8 s from now, and the pack alone takes Artifacts 0.5 s: what comes before it goes side by side.
    ask.soon();
    const parents = started(firstParents(artifacts, revision));
    const { prefetchCheckout, checkoutBaseline, checkoutDeltaKeys } = await import("@effect-ci/cloudflare/git-checkout-proxy");
    const cache = packCache(packs), base = mainBase(packs, repository).base();
    // Most likely what is fetched next: a new pack's Object takes a while to open.
    void base.then(async found => found && Promise.all((await checkoutDeltaKeys(repository, revision, found.commit)).map(key => packs(key).has()))).catch(() => undefined);
    let remembered: Promise<void> | undefined;
    const baseline = await checkoutBaseline(repository, revision, parents, { ...cache, base: () => base,
      pushed: async (...known) => { remembered = cache.pushed?.(...known).catch(() => undefined); } });
    console.info("[push-prefetch] baseline", { revision: revision.slice(0, 12), baseline: baseline?.slice(0, 12) });
    void Promise.resolve(remembered).then(based);
    const { has: _, ...claims } = cache;
    // What came after a base is small, and new: claimed without asking first whether it is stored.
    await prefetchCheckout(repository, revision, "", baseline ? claims : cache, ask, baseline);
    await remembered;
  }).then(based));

/** `list` with its first item already on its way. */
async function* rest<A>(first: Promise<IteratorResult<A>>, list: AsyncGenerator<A>): AsyncGenerator<A> {
  const { done, value } = await first;
  if (!done) { yield value; yield* list; }
}
const started = <A>(list: AsyncGenerator<A>): AsyncGenerator<A> => {
  const first = list.next();
  first.catch(() => undefined);
  return rest(first, list);
};

/** Main moved to `revision`: its pack becomes the repository's pinned base, the old one goes. */
const pinBase = (repository: string, repo: string, revision: string) =>
  withPacks(`[main-base] ${revision.slice(0, 12)}`, repo, async (packs, artifacts, ask) => {
    const { pinMainBase } = await import("@effect-ci/cloudflare/git-checkout-proxy");
    const outcome = await pinMainBase(repository, revision, "", packCache(packs), {
      pin: key => packs(key).pin(),
      unpin: key => packs(key).unpin(unpinnedBase),
      swap: (from, commit) => mainBase(packs, from).swapBase(commit),
      current: from => mainBase(packs, from).base(),
      landed: (from, base, commit, distance) => mainBase(packs, from).after("landed", base, commit, distance),
    }, ask, firstParents(artifacts, revision));
    console.info("[main-base]", { revision: revision.slice(0, 12), outcome });
  });

/** Hosts before #934 kept each repository's installed workspace until a newer one replaced it. None
 * does now, so the snapshot ledger deletes what's left (a no-op once it has). Best effort. */
const retireInstalledSnapshots = () => {
  const work = (async () => {
    const workers = await (workersModule() as Promise<{ readonly exports?: unknown }>).catch(() => undefined);
    const containers = (workers?.exports as { readonly WorkspaceContainer?: { getByName(name: string): { retireSlots(prefix: string): Promise<void> } } } | undefined)?.WorkspaceContainer;
    if (!containers) return;
    const { snapshotLedgerName } = await import("@effect-ci/cloudflare");
    await containers.getByName(snapshotLedgerName).retireSlots("installed:");
  })().catch(error => console.warn("[snapshots] installed workspaces not retired", String(error)));
  (workersModule() as Promise<{ waitUntil(promise: Promise<unknown>): void }>).then(workers => workers.waitUntil(work), () => undefined);
};

/** Workflow `events` delivery: the dispatcher instance Artifacts starts for each
 * push maps the event to the commit's run. Returns the run ID, or why it was skipped. */
export async function dispatchArtifactsPush(
  body: unknown,
  environment: ArtifactsEnvironment,
  workflow: Workflow<WorkflowParameters>,
  index?: RunIndex,
  answered?: Answered,
): Promise<{ readonly instanceId: string; readonly started: boolean } | { readonly skipped: string }> {
  let event: PushedEvent | undefined;
  try { event = pushedEvent(body); } catch { event = undefined; }
  if (!event) return { skipped: "not a push to a branch commit" };
  if (event.source.namespace !== environment.EFFECT_CI_ARTIFACTS_NAMESPACE) return { skipped: "another namespace" };
  if (event.payload.ref.startsWith("refs/effect-ci/")) return { skipped: "internal ref" };
  if (!environment.ARTIFACTS) return { skipped: "no Artifacts binding" };
  const { remote: repository, defaultBranch } = await repositoryAt(environment.ARTIFACTS, event.source.repoName, event.payload.ref);
  if (!artifactsCheckoutRepository(repository)) return { skipped: "unsupported remote" };
  const gated = await gateRawPush(environment, workflow, index, event, repository, defaultBranch);
  if (gated) return gated;
  const existing = await existingRun(workflow, event.source.repoName, event.payload.after, index);
  // The push itself was answered already. Asked again now, with a newer commit on the branch, its checks would seem to need a run.
  const told = existing.state ? undefined : await index?.runFor(event.source.repoName, answeredKey(event.payload.ref, event.payload.after)).catch(() => undefined);
  const earlier = existing.state ? undefined : told ? { run: told }
    : await answered?.({ repository, ref: event.payload.ref, revision: event.payload.after });
  if (earlier && "run" in earlier) {
    await answeredPush(environment, index, event.source.repoName, event.payload.ref, event.payload.after, defaultBranch, earlier.run);
    return { skipped: `no check would run: ${earlier.run} answers it` };
  }
  const { refused } = existing.state ? {} : await refusedByBudget(index);
  if (refused) return { skipped: refused };
  const result = await startRun(workflow, repository, event.payload.ref, event.payload.after, existing, event.source.repoName, index, earlier);
  if ("retry" in result) throw Error(`Could not start the run for ${event.payload.after}`);
  if (result.started && event.payload.ref !== `refs/heads/${defaultBranch}`) await Promise.all([branchStarted(answered, repository, event.payload.ref, event.payload.after, event.payload.before),
    pushedTree(index, event.source.repoName, event.payload.after, treeOf(environment, event.source.repoName, event.payload.after))]);
  return { instanceId: result.instanceId, started: result.started };
}

/** Mint a short-lived read token for this run's repository; it simply expires.
 * The token reaches only the host Git proxy, never the workspace. */
export const artifactsCheckout = (environment: ArtifactsEnvironment, parameters: WorkflowParameters) => {
  const name = artifactsRepoName(environment, parameters.repository);
  const binding = environment.ARTIFACTS;
  if (!name || !binding) return undefined;
  return async (checkout: (token: string | undefined) => Promise<void>) => {
    using repo = await binding.get(name);
    await checkout((await repo.createToken("read", 600)).plaintext);
  };
};

// ── Gated branches ──────────────────────────────────────────────────────────
// A protected branch moves only through the host: a push parks the commit on a
// candidate ref, the branch's merge queue (merge-queue.ts) answers it with its
// own passing run, then moves the branch with a compare-and-swap. Main is never
// at a commit that has not passed.

/** Where `effect-ci` parks a commit waiting to land on `branch` while the host checks it: the
 * merge queue's ref, like GitHub's `gh-readonly-queue/<base>/…`. Internal refs start no run. */
export const queueRef = (branch: string, revision: string) => `refs/effect-ci/queue/${branch}/${revision}`;

const pktLine = (text: string) => {
  const bytes = new TextEncoder().encode(text);
  return new TextEncoder().encode((bytes.length + 4).toString(16).padStart(4, "0") + text);
};

/** A pack with no objects: every object the update names is already in the repository. */
const emptyPack = async () => {
  const header = new Uint8Array([0x50, 0x41, 0x43, 0x4b, 0, 0, 0, 2, 0, 0, 0, 0]);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-1", header));
  const pack = new Uint8Array(header.length + digest.length);
  pack.set(header); pack.set(digest, header.length);
  return pack;
};

/** Artifacts takes one receive-pack per repository at a time: another one in the
 * meantime is answered `ERR artifacts_git_receive_pack_busy` (band 3 with side-band). */
export const storageBusy = (bytes: Uint8Array) => new TextDecoder().decode(bytes.subarray(0, 64)).includes("artifacts_git_receive_pack_busy");

/** POST a receive-pack request to Artifacts, again while it is busy with another push
 * to the same repository (up to `patienceMs`). A plain Git server never refuses this way. */
export const receivePack = async (fetcher: typeof fetch, url: string, body: Uint8Array<ArrayBuffer>, authorization: string,
  patienceMs = 60_000): Promise<{ response: Response; bytes: Uint8Array }> => {
  const started = Date.now();
  for (let attempt = 0; ; attempt++) {
    const response = await fetcher(url, { method: "POST", body,
      headers: { authorization, "content-type": "application/x-git-receive-pack-request", accept: "application/x-git-receive-pack-result" } });
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (!response.ok || !storageBusy(bytes) || Date.now() - started > patienceMs) return { response, bytes };
    await new Promise(resolve => setTimeout(resolve, Math.min(2000, 50 * 2 ** attempt) * (0.5 + Math.random())));
  }
};

/** Move one ref from `before` to `after` with Git's receive-pack, as a
 * compare-and-swap: Artifacts answers `ng <ref> stale ref` when the ref is no
 * longer at `before`. All-zero `before` creates the ref; all-zero `after` deletes it.
 * Returns "ok" or the reason Artifacts gave. */
export const updateRef = async (remote: string, token: string, ref: string, before: string, after: string,
  fetcher: typeof fetch = fetch, pack?: Uint8Array<ArrayBuffer>): Promise<"ok" | string> => {
  const parts = [pktLine(`${before} ${after} ${ref}\0 report-status\n`), new TextEncoder().encode("0000")];
  if (after !== zero) parts.push(pack ?? await emptyPack());
  const body = new Uint8Array(parts.reduce((size, part) => size + part.length, 0));
  parts.reduce((offset, part) => (body.set(part, offset), offset + part.length), 0);
  const { response, bytes } = await receivePack(fetcher, `${remote}/git-receive-pack`, body, `Bearer ${token}`);
  const text = new TextDecoder().decode(bytes);
  if (!response.ok) return `HTTP ${response.status}`;
  if (storageBusy(bytes)) return "storage stayed busy";
  if (text.includes(`ok ${ref}\n`)) return "ok";
  return text.match(/ng \S+ ([^\n]*)/)?.[1] ?? "no report from Artifacts";
};

/** Whether `ancestor` is `revision` or one of its first `limit` ancestors. Throws MissingObject when it wasn't
 * found and one of them couldn't be read. */
export const descends = async (artifacts: ArtifactsRepo, revision: string, ancestor: string, limit = 500): Promise<boolean> => {
  const seen = new Set<string>();
  const queue = [revision];
  let missing: MissingObject | undefined;
  while (queue.length && seen.size < limit) {
    const hash = queue.shift()!;
    if (hash === ancestor) return true;
    if (seen.has(hash)) continue;
    seen.add(hash);
    try { queue.push(...(await readObject(`commit ${hash.slice(0, 7)}`, () => answering("commit", () => artifacts.readCommit(hash).catch(() => null)))).parents); }
    catch (error) { if (!(error instanceof MissingObject)) throw error; missing ??= error; }
  }
  if (missing) throw missing;
  return false;
};

/** The checks a push already asked about, that no earlier pass answers: the run it starts asks about the others only. */
export type MustRun = Pick<RemoteWorkflowParameters, "mustRun">;
/** What a push learned that no earlier run answers. `startAhead`: starts the Containers of `mustRun.ahead` for the run `id`
 * that is being made. They stop if it never `comes`, and check nothing out before `based`. */
export type Asked = MustRun & { readonly startAhead?: (id: string, run: AheadOf) => void };
export type AheadOf = { readonly comes: Promise<boolean>; readonly based?: Promise<unknown> | undefined };
const mustRun = (earlier: Asked | undefined): MustRun => earlier?.mustRun?.checks.length ? { mustRun: earlier.mustRun } : {};
/** The green run that answers a commit, when no check would run for it (kept-plan.ts): on a branch, in the merge queue (`queue`), or landed. */
export type Answered = ((parameters: { readonly repository: string; readonly ref: string; readonly revision: string; readonly queue?: { readonly base: string } },
  /** Whether it is asked at all: until then it only reads. */ wanted?: Promise<boolean>) => Promise<AnsweredBy | Asked | undefined>) & {
  /** A branch's run of this commit was made: its older checks that read something it changed stop now, not once that run starts.
   * `before`: the commit this push replaced, whose own call may come later. */
  readonly started?: (pushed: { readonly repository: string; readonly ref: string; readonly revision: string; readonly before?: string }) => Promise<unknown> };

/** Best effort: the run tells its branch itself once it starts. */
const branchStarted = async (answered: Answered | undefined, repository: string, ref: string, revision: string, before: string | undefined) =>
  answered?.started?.({ repository, ref, revision, ...(before && before !== zero ? { before } : {}) }).catch(error => console.warn("[artifacts-run] its branch wasn't told", { revision, error: String(error) }));

/** A pushed branch commit's run, or the earlier one that answers it. */
export const startArtifactsBranchRun = async (environment: ArtifactsEnvironment, workflow: Workflow<WorkflowParameters>,
  index: RunIndex | undefined, repo: string, ref: string, revision: string, answered?: Answered, before?: string) => {
  const binding = environment.ARTIFACTS!;
  const [at, existing] = await Promise.all([repositoryAt(binding, repo, ref), existingRun(workflow, repo, revision, index)]);
  const earlier = existing.state ? undefined : await answered?.({ repository: at.remote, ref, revision });
  if (earlier && "run" in earlier) {
    await answeredPush(environment, index, repo, ref, revision, at.defaultBranch, earlier.run);
    return { instanceId: earlier.run, started: false, answered: earlier };
  }
  const result = await startRun(workflow, at.remote, ref, revision, existing, repo, index, earlier);
  if ("started" in result && result.started && ref !== `refs/heads/${at.defaultBranch}`) await Promise.all([branchStarted(answered, at.remote, ref, revision, before), pushedTree(index, repo, revision, treeOf(environment, repo, revision))]);
  return "retry" in result ? undefined : result;
};

/** The run of a commit waiting in `branch`'s merge queue: a `MergeQueue` event on its queue
 * ref, so steps for `branch` (deploys) and its deploy credentials wait until it lands. */
export const startQueueRun = async (environment: ArtifactsEnvironment, workflow: Workflow<WorkflowParameters>,
  index: RunIndex | undefined, repo: string, branch: string, revision: string, answered?: Answered, known?: { readonly remote: string }) => {
  const binding = environment.ARTIFACTS!;
  const at = known ?? await repositoryAt(binding, repo, `refs/heads/${branch}`), running = existingRun(workflow, repo, revision, index, branch);
  // What the answer reads first, it reads beside this look. It asks nothing about a commit that has a run.
  const answer = answered?.({ repository: at.remote, ref: queueRef(branch, revision), revision, queue: { base: branch } }, running.then(({ state }) => !state));
  answer?.catch(() => undefined);
  const existing = await running, earlier = existing.state ? undefined : await answer;
  if (earlier && "run" in earlier) return { instanceId: earlier.run, started: false, answered: earlier };
  const result = await startRun(workflow, at.remote, queueRef(branch, revision), revision, existing, repo, index, earlier, { queue: { base: branch } });
  return "retry" in result ? undefined : result;
};

/** After the queue moved `branch` to `revision`: the branch's own `Push` run. Its checks replay
 * from the queue run's receipts; what only runs on the branch (deploy) runs now. None when an earlier one
 * answers it (`answered`): never for a commit that landed before. */
export const startLandedRun = async (environment: ArtifactsEnvironment, workflow: Workflow<WorkflowParameters>, index: RunIndex | undefined,
  repo: string, branch: string, revision: string, answered?: Answered, known?: { readonly remote: string }) => {
  const id = landedRunId(repo, branch, revision), ref = `refs/heads/${branch}`;
  const { remote } = known ?? await repositoryAt(environment.ARTIFACTS!, repo, ref);
  const earlier = await answered?.({ repository: remote, ref, revision });
  if (earlier && "run" in earlier) {
    void pinBase(remote, repo, revision);
    return { instanceId: earlier.run, started: false, answered: earlier };
  }
  try {
    const params: RemoteWorkflowParameters = { trigger: "remote", repository: remote, ref, revision, ...mustRun(earlier) };
    await index?.startPlan?.(repo, ref, id);
    await createRun(workflow, { id, params }, earlier);
    console.info("[artifacts-run] landed", { id, branch, revision });
    void pinBase(remote, repo, revision);
    retireInstalledSnapshots();
    return { instanceId: id, started: true };
  } catch (error) {
    if (await runState(workflow, id)) return { instanceId: id, started: false };
    console.error("[artifacts-run] landed start failed", { id, error: String(error) });
    return undefined;
  }
};

/** Whether a run passed, failed, or is still going. */
export const outcomeOf = (state: string | undefined) =>
  state === "complete" ? "passed" : state === "errored" || state === "terminated" ? "failed" : "running";

/** Whether there may be such a run: false only when the platform says there is none. */
export const mayExist = async (workflow: Workflow<WorkflowParameters>, instanceId: string) =>
  workflow.get(instanceId).then(() => true, error => !/not.found/i.test(String(error)));

/** Whether a run is over, however it ended, or is gone. Throws when it can't tell: a run that may still
 * deploy never counts as over. */
export const runEnded = async (workflow: Workflow<WorkflowParameters>, instanceId: string) => {
  let instance: WorkflowInstance;
  try { instance = await workflow.get(instanceId); }
  catch (error) {
    if (String(error).includes("instance.not_found")) return true;
    throw error;
  }
  const { status } = await instance.status();
  if (status === "unknown") throw new Error("Its status is unknown");
  return ["complete", "errored", "terminated"].includes(status);
};

/** `outcomeOf`, telling a run paused on `waitForEvent` (an approval) from one still working. */
export const runPhase = async (workflow: Workflow<WorkflowParameters>, instanceId: string) => {
  const state = await runState(workflow, instanceId);
  // No answer says nothing about the run: it is asked again.
  if (state === undefined && await mayExist(workflow, instanceId)) return "running";
  // No such run (retention, a deleted instance) never finishes: it failed.
  return state === "waiting" ? "waiting" : state === "complete" ? "passed" : state === undefined || state === "errored" || state === "terminated" ? "failed" : "running";
};

/** After a passing run: move `branch` from `base` to `revision` (compare-and-swap). The caller drops the
 * candidate ref (`dropCandidate`) once the branch's own run has started: nothing waits on that. */
export const landGated = async (environment: ArtifactsEnvironment, index: RunIndex | undefined, repo: string,
  branch: string, base: string, revision: string, calls?: Calls, opened?: Promise<ArtifactsRepo | undefined>, first?: boolean): Promise<"ok" | "moved" | string> => {
  const moved = await hostUpdateRef(environment, index, repo, branch, base, revision, calls, opened);
  // Any refusal while the branch is no longer at `base` means another push landed first.
  if (moved !== "ok" && (await repositoryAt(environment.ARTIFACTS!, repo, `refs/heads/${branch}`).catch(() => undefined))?.head !== base) return "moved";
  // Recorded before anything else: the branch's own run of it asks.
  if (moved === "ok") await index?.setLanded?.(repo, branch, revision, first);
  if (moved === "ok") console.info("[artifacts-gate] landed", { repo, branch, base, revision });
  return moved;
};

/** `ci setup` pushes an empty commit to a ref under this one: the host builds the project's image from the commit it landed. */
export const setupRefs = "refs/effect-ci/setup/";
/** A push to `refs/effect-ci/follow/<branch>/<commit>` follows the run of a commit on that branch, and stores nothing. */
export const followRefs = "refs/effect-ci/follow/";
/** That run, always one of this repository's own. The branch's own of a commit that landed there, before it landed the merge queue's, and on any other branch its push's. */
export const followedRun = async (workflow: Workflow<WorkflowParameters>, index: RunIndex | undefined, repo: string, defaultBranch: string, branch: string, commit: string) => {
  const own = await index?.runFor(repo, landedRunKey(branch, commit)).catch(() => undefined) ?? landedRunId(repo, branch, commit);
  if (await runState(workflow, own)) return own;
  const queued = await existingRun(workflow, repo, commit, index, branch);
  return queued.state || branch === defaultBranch ? queued.current : (await existingRun(workflow, repo, commit, index)).current;
};

/** A queue ref has done its job, landed or not. */
export const dropCandidate = (environment: ArtifactsEnvironment, repo: string, branch: string, revision: string) =>
  dropRef(environment, repo, queueRef(branch, revision), revision);

/** Delete a ref of the host's own (`refs/effect-ci/…`). */
export const dropRef = async (environment: ArtifactsEnvironment, repo: string, ref: string, revision: string) => {
  using artifacts = await environment.ARTIFACTS!.get(repo);
  const { remote } = await artifacts.info();
  const write = await artifacts.createToken("write", 60);
  try { await updateRef(remote, write.plaintext, ref, revision, zero); }
  catch { /* already gone */ }
};

/** Move `branch` as the host, remembering the move so its own pushed event passes through. */
const hostUpdateRef = async (environment: ArtifactsEnvironment, index: RunIndex | undefined, repo: string, branch: string,
  before: string, after: string, calls?: Calls, opened?: Promise<ArtifactsRepo | undefined>): Promise<"ok" | string> => {
  const ready = await opened;
  using own = ready ? undefined : await environment.ARTIFACTS!.get(repo);
  const artifacts = ready ?? own!;
  const minted = artifacts.createToken("write", 120);
  // Recorded before the branch can move.
  const recorded = Promise.resolve(index?.recordHostMove?.(repo, branch, before, after));
  const forget = () => index?.forgetHostMove?.(repo, branch, before, after).catch(() => undefined);
  const [{ remote }, write] = await Promise.all([artifacts.info(), minted, recorded])
    .catch(async (error: unknown) => { await recorded.catch(() => undefined); await forget(); throw error; });
  const move = () => updateRef(remote, write.plaintext, `refs/heads/${branch}`, before, after);
  const moved = await (calls ? calls.time("worker", "push the landing", move) : move());
  if (moved !== "ok") await forget();
  return moved;
};

/** Where a take-back returns the branch: `before`, unless `before` is itself a raw push the host
 * took back and still holds (its pending merge), then what that one returned to. */
const trustedBase = async (index: RunIndex, repo: string, before: string) => {
  let base = before;
  for (let hops = 0; hops < 50; hops++) {
    const pending = await index.pendingMerge?.(repo, base);
    if (!pending) return base;
    base = pending.base;
  }
  return base;
};

type GateResult = { readonly instanceId: string; readonly started: boolean; readonly gated?: true } | { readonly skipped: string };

/** A plain `git push` to the default branch. Artifacts cannot refuse it, so the
 * host takes it back: the branch returns to the last commit it trusts, the commit waits
 * on its candidate ref, and its MergeQueue run lands it when it passes (landPendingMerge).
 * The host's own moves start nothing. A commit whose MergeQueue run already passed (or
 * that the host landed before) stays, as a landing. New branches and hosts without the
 * bookkeeping pass through. */
const gateRawPush = async (environment: ArtifactsEnvironment, workflow: Workflow<WorkflowParameters>, index: RunIndex | undefined,
  event: PushedEvent, repository: string, defaultBranch: string | undefined,
): Promise<GateResult | undefined> => {
  const repo = event.source.repoName, { ref, after } = event.payload, before = event.payload.before;
  if (!index?.recordHostMove || !index.takeHostMove || !index.setPendingMerge || !defaultBranch || !before || !sha.test(before)) return undefined;
  const branch = ref.slice("refs/heads/".length), main = branch === defaultBranch;
  // A landing or a take-back by the host, on any branch: it already started what that move needs. The first
  // landing creates the branch, so its event's `before` is all zeros.
  if (await index.takeHostMove(repo, branch, before, after)) {
    // What passes in its run there counts for the default branch, as a push's does (`pushedRuns`). Best effort.
    if (!main && !await index.runFor(repo, pushedBranchKey(after)).catch(() => "")) await Promise.all([index.setRunFor(repo, pushedBranchKey(after), branch).catch(() => undefined), pushedTree(index, repo, after, treeOf(environment, repo, after))]);
    return { skipped: "the host's own move" };
  }
  if (!main) return undefined;
  // A raw push that creates the branch is gated like any other: taken back to no branch at all
  // (`before` is all zeros), it lands when its MergeQueue run passes.
  const queued = await existingRun(workflow, repo, after, index, defaultBranch);
  if (queued.state === "complete" || await index.landed?.(repo, defaultBranch, after)) {
    // Checked as a MergeQueue run already: the push is a landing, when the branch is still there.
    const { head } = await repositoryAt(environment.ARTIFACTS!, repo, ref);
    if (head !== after) return { skipped: "the branch moved again" };
    await index.setLanded?.(repo, defaultBranch, after);
    const landed = await startLandedRun(environment, workflow, index, repo, defaultBranch, after);
    if (!landed) throw Error(`Could not start ${defaultBranch}'s run of ${after}`);
    console.info("[artifacts-gate] a raw push of a checked commit stays", { repo, branch: defaultBranch, after });
    return landed;
  }
  // Park the commit first, so it is never only on a branch the host is about to move.
  using artifacts = await environment.ARTIFACTS!.get(repo);
  const write = await artifacts.createToken("write", 120);
  await updateRef(repository, write.plaintext, queueRef(defaultBranch, after), zero, after);
  // Pending before the take-back, so a raw push on top of this one returns past it.
  const base = await trustedBase(index, repo, before);
  await index.setPendingMerge(repo, after, { branch: defaultBranch, base });
  const reverted = await hostUpdateRef(environment, index, repo, defaultBranch, after, base);
  // Refused: the branch moved again since. That push's own event takes it back; this commit
  // stays parked and gated all the same, and never runs as the branch.
  if (reverted !== "ok") console.info("[artifacts-gate] not reverted; gated anyway", { repo, after, reverted });
  // Taken back all the same: an unchecked commit never stays on the branch. Pushed again, it runs.
  const { refused } = queued.state ? {} : await refusedByBudget(index);
  if (refused) return { skipped: refused };
  const started = await startRun(workflow, repository, queueRef(defaultBranch, after), after, queued, repo, index, undefined, { queue: { base: defaultBranch } });
  if ("retry" in started) throw Error(`Could not start the run for ${after}`);
  console.info("[artifacts-gate] took back a push to an unchecked commit", { repo, branch: defaultBranch, before, base, after, instanceId: started.instanceId });
  return { instanceId: started.instanceId, started: started.started, gated: true };
};

/** After a passing MergeQueue run: land the raw push gateRawPush took back. On its base, or as a
 * fast-forward of wherever the branch is now (another commit landed first). Any other run of the
 * commit lands nothing: only the queue checks a commit for the branch. */
export const landPendingMerge = async (environment: ArtifactsEnvironment, index: RunIndex, repo: string, revision: string,
  workflow: Workflow<WorkflowParameters> | undefined, run: { readonly queue?: { readonly base: string } | undefined }, answered?: Answered) => {
  if (!run.queue || !environment.ARTIFACTS) return null;
  // Read before anything moves: once the branch did, its own run (the deploy) starts without asking storage again.
  const known = await (async () => { using artifacts = await environment.ARTIFACTS!.get(repo); return await artifacts.info(); })();
  // Taken once its own run is on its way: a try that stopped before that is made again, and does what is left.
  const pending = await index.pendingMerge?.(repo, revision);
  // Another branch's queue may ask less.
  if (!pending || pending.branch !== run.queue.base) return null;
  const land = async () => {
    const moved = await landGated(environment, index, repo, pending.branch, pending.base, revision);
    if (moved !== "moved") return moved;
    const head = await branchHead(environment, repo, pending.branch);
    // An earlier try moved it.
    if (head === revision) { await index.setLanded?.(repo, pending.branch, revision); return "ok"; }
    using artifacts = await environment.ARTIFACTS!.get(repo);
    if (head === zero || !await descends(artifacts, revision, head).catch(error => { console.warn("[artifacts-gate] not landed", { repo, revision, error: String(error) }); return false; })) return moved;
    return await landGated(environment, index, repo, pending.branch, head, revision);
  };
  const moved = await land();
  // It ran as a MergeQueue event; on the branch now, the branch's own run.
  if (moved === "ok" && workflow && !await startLandedRun(environment, workflow, index, repo, pending.branch, revision, answered, known))
    throw Error(`Could not start ${pending.branch}'s run of ${revision}`);
  await index.takePendingMerge?.(repo, revision);
  if (moved === "ok") await dropCandidate(environment, repo, pending.branch, revision);
  console.info("[artifacts-gate] pending merge", { repo, revision, ...pending, moved });
  return { ...pending, revision, moved };
};

/** Whether a run is its default branch's run of a commit the host landed there. Only that run
 * gets the deploy token and writes the branch's receipts. */
export const landedRun = async (index: RunIndex | undefined, repo: string | undefined, defaultBranch: string | undefined,
  run: { readonly ref?: string; readonly revision?: string; readonly queue?: unknown }): Promise<boolean> =>
  !!repo && !!defaultBranch && !run.queue && !!run.revision && run.ref === `refs/heads/${defaultBranch}` &&
  await (index?.landed?.(repo, defaultBranch, run.revision) ?? Promise.resolve(false)).catch(() => false);

/** `POST /runs`: a run as an Artifacts repository's default branch only for a commit the host
 * landed there. Any other ref, or another host's repository, runs (without the deploy token). */
export const remoteRunAllowed = async (environment: ArtifactsEnvironment, index: RunIndex | undefined,
  input: { readonly repository: string; readonly ref?: string; readonly revision: string }): Promise<boolean> => {
  const repo = artifactsRepoName(environment, input.repository);
  if (!repo || !environment.ARTIFACTS || !input.ref?.startsWith("refs/heads/")) return true;
  const { defaultBranch } = await repositoryAt(environment.ARTIFACTS, repo, input.ref);
  if (!defaultBranch || input.ref !== `refs/heads/${defaultBranch}`) return true;
  return landedRun(index, repo, defaultBranch, input);
};

/** `POST /runs`: a run someone starts by hand runs every check: rerunning an older commit must ship it again,
 * though that commit's own pass still matches. */
export const forcedRun = async (request: Request): Promise<Request> => {
  const body = await request.clone().json().catch(() => undefined);
  return body && typeof body === "object" && !Array.isArray(body) ? new Request(request, { body: JSON.stringify({ ...body, force: true }) }) : request;
};
