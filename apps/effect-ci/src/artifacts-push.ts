import type { RemoteWorkflowParameters, WorkflowParameters } from "@effect-ci/github-cloudflare";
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
  /** Gated branches: the commit the host itself last set `branch` to, so its own pushed event is not gated again. */
  hostMoved?(repo: string, branch: string): Promise<string | undefined>;
  setHostMoved?(repo: string, branch: string, revision: string): Promise<void>;
  /** A raw push the host took back off a gated branch: land it when its run passes. */
  setPendingMerge?(repo: string, revision: string, merge: PendingMerge): Promise<void>;
  takePendingMerge?(repo: string, revision: string): Promise<PendingMerge | undefined>;
}

export interface PendingMerge { readonly branch: string; readonly base: string }

/** Same files, same ref, same toolchain, same result: the tree carries the project's
 * workflow and lockfile, the host settings carry the toolchain. The ref is part of
 * the key because a workflow runs different steps per ref (a deploy only on main):
 * a squash to main gets its own run, where each `reuse: true` check replays from a
 * receipt and main-only steps still run. */
export const passedRunKey = (environment: ArtifactsEnvironment, tree: string, ref: string): string =>
  [tree, ref, environment.EFFECT_CI_CLI_VERSION ?? "", environment.EFFECT_CI_WORKSPACE_IMAGE ?? "",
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
    ? { namespace: environment.EFFECT_CI_ARTIFACTS_NAMESPACE, events: "workflow" as const, merges: true as const } : undefined;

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

/** Same commit, same run: redelivered events and pushes to several branches
 * reuse one Workflow instance. `effect-ci push` derives the same ID, so a CLI
 * start and the push event's dispatch never run the same commit twice. */
export const artifactsRunId = (repo: string, revision: string): string =>
  `artifacts-${repo.replace(/[^A-Za-z0-9_-]/g, "-").slice(0, 48)}-${revision}`;

/** The repository's remote and the commit at `ref`, read through the binding.
 * `log` is asked for the full ref, then the branch name. */
const repositoryAt = async (binding: Artifacts, repo: string, ref: string) => {
  using artifacts = await binding.get(repo);
  const { remote, defaultBranch } = await artifacts.info();
  let head: string | undefined;
  for (const candidate of [ref, ref.replace(/^refs\/heads\//, "")]) {
    head = await artifacts.log({ ref: candidate, limit: 1 }).then(commits => commits[0]?.hash, () => undefined);
    if (head) break;
  }
  return { remote, head, defaultBranch };
};

/** Server-Timing for one request: each step's duration, in order. */
const stepTimer = () => {
  const steps: Array<[string, number]> = [];
  let last = performance.now();
  return {
    mark: (name: string) => { const now = performance.now(); steps.push([name, now - last]); last = now; },
    header: () => steps.map(([name, ms]) => `${name};dur=${Math.round(ms)}`).join(", "),
  };
};
type Mark = (name: string) => void;

/** `output` is the finished run's result, when it passed: the caller needs nothing else. */
type RunStart = { readonly instanceId: string; readonly started: boolean; readonly reused?: true; readonly output?: unknown } | { readonly retry: true };

/** undefined: no such run. "unknown": it exists, but its status could not be read. */
const runStatus = async (workflow: Workflow<WorkflowParameters>, id: string): Promise<{ readonly status: string; readonly output?: unknown } | undefined> => {
  let instance: WorkflowInstance;
  try { instance = await workflow.get(id); } catch { return undefined; }
  try { return await instance.status(); } catch { return { status: "unknown" }; }
};
const runState = async (workflow: Workflow<WorkflowParameters>, id: string) => (await runStatus(workflow, id))?.status;
const passedOutput = (status: { readonly status: string; readonly output?: unknown } | undefined) =>
  status?.status === "complete" && status.output !== undefined ? { output: status.output } : {};

/** What answers this commit now: its own first run, or the attempt or passing
 * run the index points it at. The two lookups run together. */
const existingRun = async (workflow: Workflow<WorkflowParameters>, repo: string, revision: string, index?: RunIndex) => {
  const own = artifactsRunId(repo, revision);
  const [alias, ownStatus] = await Promise.all([index?.runFor(repo, revision).catch(() => undefined), runStatus(workflow, own)]);
  const status = alias && alias !== own ? await runStatus(workflow, alias) : ownStatus;
  return { own, current: alias ?? own, state: status?.status, finished: passedOutput(status) };
};
type ExistingRun = Awaited<ReturnType<typeof existingRun>>;

/** The run for one pushed commit. In order: the commit's run unless it failed,
 * a passing run of the same tree (a merge, rebase or squash of a checked branch),
 * or a new run. A failed or stopped run is never reused. */
const startRun = async (
  workflow: Workflow<WorkflowParameters>, repository: string, ref: string, revision: string,
  existing: ExistingRun, repo: string,
  reuse?: { readonly index: RunIndex; readonly key?: string },
  mark: Mark = () => {},
): Promise<RunStart> => {
  const params: RemoteWorkflowParameters = { trigger: "remote", repository, ref, revision };
  const { own, current, state, finished } = existing;
  const failed = state === "errored" || state === "terminated";
  if (state && !(failed && reuse)) return { instanceId: current, started: false, ...finished };
  if (!state && reuse?.key) {
    const passed = await reuse.index.passedRun(repo, reuse.key).catch(() => undefined);
    mark("index-tree");
    const status = passed ? await runStatus(workflow, passed) : undefined;
    if (passed) mark("passed-status");
    if (passed && status?.status === "complete") {
      await reuse.index.setRunFor(repo, revision, passed);
      mark("index-write");
      console.info("[artifacts-run] same tree passed", { revision, passed });
      return { instanceId: passed, started: false, reused: true, ...passedOutput(status) };
    }
  }
  const id = failed ? `${own}-${Date.now().toString(36)}` : current;
  // Point the commit at its new attempt first, so a concurrent start finds it.
  if (id !== own) await reuse?.index.setRunFor(repo, revision, id);
  try {
    await workflow.create({ id, params });
    mark("workflow-create");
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
  const { remote: repository, defaultBranch } = await repositoryAt(environment.ARTIFACTS, event.source.repoName, event.payload.ref);
  if (!artifactsCheckoutRepository(repository)) return { skipped: "unsupported remote" };
  const [tree, existing] = await Promise.all([
    index ? artifactsTree(environment.ARTIFACTS, event.source.repoName, event.payload.after) : undefined,
    existingRun(workflow, event.source.repoName, event.payload.after, index),
  ]);
  const gated = await gateRawPush(environment, workflow, index, event, repository, defaultBranch, existing,
    tree ? passedRunKey(environment, tree, event.payload.ref) : undefined);
  if (gated) return gated;
  const result = await startRun(workflow, repository, event.payload.ref, event.payload.after, existing, event.source.repoName,
    index ? { index, ...(tree ? { key: passedRunKey(environment, tree, event.payload.ref) } : {}) } : undefined);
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
  const timer = stepTimer();
  timer.mark("parse");
  // Independent reads together: the branch head, the commit's tree, and any run
  // that already answers the commit. Nothing starts until the head is confirmed.
  const [at, tree, existing] = await Promise.all([
    repositoryAt(environment.ARTIFACTS, repo, ref).catch(() => undefined),
    index ? artifactsTree(environment.ARTIFACTS, repo, revision) : undefined,
    existingRun(workflow, repo, revision, index),
  ]);
  timer.mark("lookups");
  if (!at) return new Response(`Artifacts repository ${repo} not found`, { status: 404 });
  const { remote: repository, head } = at;
  if (head !== revision) return new Response(`${ref} is at ${head ?? "no commit"}, not ${revision}`, { status: 409 });
  if (!artifactsCheckoutRepository(repository)) return new Response("Unsupported Artifacts remote", { status: 400 });
  const result = await startRun(workflow, repository, ref, revision, existing, repo,
    index ? { index, ...(tree ? { key: passedRunKey(environment, tree, ref) } : {}) } : undefined, timer.mark);
  if ("retry" in result) return new Response("Could not start the run; try again", { status: 503 });
  // A passing run that already finished comes back whole: no event stream to replay.
  return Response.json({ instanceId: result.instanceId, ...(result.reused ? { reused: true } : {}),
    ...("output" in result ? { status: "complete", output: result.output } : {}) },
    { status: result.started ? 201 : 200, headers: { "server-timing": timer.header() } });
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

// ── Gated branches ──────────────────────────────────────────────────────────
// A protected branch moves only through the host: `effect-ci push` (on the
// branch) or `effect-ci merge` pushes the commit to a candidate ref, the host
// answers it with a passing run (its own, or one of the same tree), then moves
// the branch with a compare-and-swap. Main is never at a commit that has not passed.

/** Where `effect-ci` parks a commit while the host checks it. Internal refs start no run. */
export const candidateRef = (revision: string) => `refs/effect-ci/candidates/${revision}`;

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

/** Move one ref from `before` to `after` with Git's receive-pack, as a
 * compare-and-swap: Artifacts answers `ng <ref> stale ref` when the ref is no
 * longer at `before`. All-zero `before` creates the ref; all-zero `after` deletes it.
 * Returns "ok" or the reason Artifacts gave. */
export const updateRef = async (remote: string, token: string, ref: string, before: string, after: string,
  fetcher: typeof fetch = fetch): Promise<"ok" | string> => {
  const parts = [pktLine(`${before} ${after} ${ref}\0 report-status\n`), new TextEncoder().encode("0000")];
  if (after !== zero) parts.push(await emptyPack());
  const body = new Uint8Array(parts.reduce((size, part) => size + part.length, 0));
  parts.reduce((offset, part) => (body.set(part, offset), offset + part.length), 0);
  const response = await fetcher(`${remote}/git-receive-pack`, {
    method: "POST", body,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/x-git-receive-pack-request",
      accept: "application/x-git-receive-pack-result" },
  });
  const text = await response.text();
  if (!response.ok) return `HTTP ${response.status}`;
  if (text.includes(`ok ${ref}\n`)) return "ok";
  return text.match(/ng \S+ ([^\n]*)/)?.[1] ?? "no report from Artifacts";
};

/** Whether `ancestor` is `revision` or one of its first `limit` ancestors. */
const descends = async (artifacts: ArtifactsRepo, revision: string, ancestor: string, limit = 500): Promise<boolean> => {
  const seen = new Set<string>();
  const queue = [revision];
  while (queue.length && seen.size < limit) {
    const hash = queue.shift()!;
    if (hash === ancestor) return true;
    if (seen.has(hash)) continue;
    seen.add(hash);
    const commit = await artifacts.readCommit(hash).catch(() => null);
    if (commit) queue.push(...commit.parents);
  }
  return false;
};

export type MergeAnswer =
  | { readonly merged: true; readonly branch: string; readonly revision: string; readonly instanceId: string; readonly reused?: true; readonly already?: true }
  | { readonly checking: true; readonly instanceId: string; readonly started: boolean; readonly reused?: true };

/** `POST /artifacts/merges` `{ repo, branch, revision, base, instanceId? }`.
 *
 * Moves `branch` from `base` to `revision` only when a passing run answers
 * `revision`. Without one, it starts (or names) the run and answers 202: follow
 * it, then ask again with its `instanceId`. 409: the branch is no longer at
 * `base` or `revision` does not contain it (rebase and retry). 422: the run failed. */
export async function mergeArtifactsRun(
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
  const input = await request.json().catch(() => undefined) as Record<string, unknown> | undefined;
  const { repo, branch, revision, base, instanceId } = input ?? {};
  if (typeof repo !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/.test(repo) ||
      typeof branch !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_./-]{0,199}$/.test(branch) || branch.includes("..") ||
      typeof revision !== "string" || !sha.test(revision) || revision === zero ||
      typeof base !== "string" || !sha.test(base) ||
      instanceId !== undefined && (typeof instanceId !== "string" || !/^[A-Za-z0-9_-]{1,100}$/.test(instanceId)))
    return new Response("Expected { repo, branch, revision: <SHA>, base: <SHA the branch is at, or 40 zeros>, instanceId? }", { status: 400 });
  const ref = `refs/heads/${branch}`;
  const timer = stepTimer();
  const at = await repositoryAt(environment.ARTIFACTS, repo, ref).catch(() => undefined);
  timer.mark("head");
  if (!at) return new Response(`Artifacts repository ${repo} not found`, { status: 404 });
  const { remote: repository, head } = at;
  if (!artifactsCheckoutRepository(repository)) return new Response("Unsupported Artifacts remote", { status: 400 });
  const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "server-timing": timer.header() } });
  const existing = await existingRun(workflow, repo, revision, index);
  timer.mark("run");
  if (head === revision) return json({ merged: true, already: true, branch, revision, instanceId: existing.current });
  if ((head ?? zero) !== base) return json({ error: "moved", branch, head: head ?? zero }, 409);
  using artifacts = await environment.ARTIFACTS.get(repo);
  if (base !== zero && !await descends(artifacts, revision, base))
    return json({ error: "not-fast-forward", branch, head: base }, 409);
  timer.mark("ancestry");

  // Which run answers the revision: the one the caller followed, or the run push would choose.
  let answer: { instanceId: string; state: string | undefined; started: boolean; reused?: true };
  if (typeof instanceId === "string") {
    if (instanceId !== existing.own && instanceId !== existing.current)
      return json({ error: "not this revision's run", instanceId }, 400);
    answer = { instanceId, state: await runState(workflow, instanceId), started: false };
  } else {
    const tree = index ? await artifactsTree(environment.ARTIFACTS, repo, revision) : undefined;
    const started = await startRun(workflow, repository, ref, revision, existing, repo,
      index ? { index, ...(tree ? { key: passedRunKey(environment, tree, ref) } : {}) } : undefined, timer.mark);
    if ("retry" in started) return new Response("Could not start the run; try again", { status: 503 });
    answer = { instanceId: started.instanceId, started: started.started, ...(started.reused ? { reused: true as const } : {}),
      state: started.started ? "queued" : await runState(workflow, started.instanceId) };
  }
  timer.mark("status");
  if (answer.state === "errored" || answer.state === "terminated")
    return json({ error: "failed", branch, instanceId: answer.instanceId, state: answer.state }, 422);
  if (answer.state !== "complete")
    return json({ checking: true, instanceId: answer.instanceId, started: answer.started, ...(answer.reused ? { reused: true } : {}) }, 202);

  // Passed: move the branch, only if it is still where the caller saw it.
  const write = await artifacts.createToken("write", 120);
  try {
    await index?.setHostMoved?.(repo, branch, revision);
    const moved = await updateRef(repository, write.plaintext, ref, base, revision);
    timer.mark("update-ref");
    if (moved === "stale ref") {
      const now = (await repositoryAt(environment.ARTIFACTS, repo, ref).catch(() => undefined))?.head ?? zero;
      return json({ error: "moved", branch, head: now }, 409);
    }
    if (moved !== "ok") return json({ error: `Artifacts refused the update: ${moved}` }, 502);
    // The candidate ref has done its job.
    await updateRef(repository, write.plaintext, candidateRef(revision), revision, zero).catch(() => undefined);
    console.info("[artifacts-merge]", { repo, branch, base, revision, instanceId: answer.instanceId });
  } finally {
    await artifacts.revokeToken(write.plaintext).catch(() => false);
  }
  return json({ merged: true, branch, revision, instanceId: answer.instanceId, ...(answer.reused ? { reused: true } : {}) });
}

/** Move `branch` as the host, remembering the move so its own pushed event passes through. */
const hostUpdateRef = async (environment: ArtifactsEnvironment, index: RunIndex, repo: string, branch: string,
  before: string, after: string): Promise<"ok" | string> => {
  using artifacts = await environment.ARTIFACTS!.get(repo);
  const { remote } = await artifacts.info();
  const write = await artifacts.createToken("write", 120);
  try {
    await index.setHostMoved?.(repo, branch, after);
    return await updateRef(remote, write.plaintext, `refs/heads/${branch}`, before, after);
  } finally {
    await artifacts.revokeToken(write.plaintext).catch(() => false);
  }
};

/** A plain `git push` to the default branch. Artifacts cannot refuse it, so the
 * host takes it back: the branch returns to `before`, the commit waits on its
 * candidate ref, and the commit's run lands it when it passes (landPendingMerge).
 * Commits that already passed (by commit or by tree), the host's own moves, new
 * branches and hosts without the bookkeeping pass through. */
const gateRawPush = async (environment: ArtifactsEnvironment, workflow: Workflow<WorkflowParameters>, index: RunIndex | undefined,
  event: PushedEvent, repository: string, defaultBranch: string | undefined, existing: ExistingRun, treeKey: string | undefined,
): Promise<{ readonly instanceId: string; readonly started: boolean; readonly gated: true } | undefined> => {
  const repo = event.source.repoName, { ref, after } = event.payload, before = event.payload.before;
  if (!index?.setHostMoved || !index.setPendingMerge || !defaultBranch ||
      ref !== `refs/heads/${defaultBranch}` || !before || !sha.test(before) || before === zero) return undefined;
  if (await index.hostMoved?.(repo, defaultBranch) === after) return undefined;
  if (existing.state === "complete") return undefined;
  const passed = treeKey ? await index.passedRun(repo, treeKey).catch(() => undefined) : undefined;
  if (passed && await runState(workflow, passed) === "complete") return undefined;
  // Park the commit first, so it is never only on a branch the host is about to move.
  using artifacts = await environment.ARTIFACTS!.get(repo);
  const write = await artifacts.createToken("write", 120);
  try { await updateRef(repository, write.plaintext, candidateRef(after), zero, after); }
  finally { await artifacts.revokeToken(write.plaintext).catch(() => false); }
  const reverted = await hostUpdateRef(environment, index, repo, defaultBranch, after, before);
  // Someone moved the branch again since: theirs is gated by its own event.
  if (reverted !== "ok") { console.info("[artifacts-gate] not reverted", { repo, after, reverted }); return undefined; }
  await index.setPendingMerge(repo, after, { branch: defaultBranch, base: before });
  const started = await startRun(workflow, repository, ref, after, existing, repo, { index });
  if ("retry" in started) throw Error(`Could not start the run for ${after}`);
  console.info("[artifacts-gate] took back a push to an unchecked commit", { repo, branch: defaultBranch, before, after, instanceId: started.instanceId });
  return { instanceId: started.instanceId, started: started.started, gated: true };
};

/** After a passing run: land the raw push gateRawPush took back, if the branch is still where it was. */
export const landPendingMerge = async (environment: ArtifactsEnvironment, index: RunIndex, repo: string, revision: string) => {
  const pending = await index.takePendingMerge?.(repo, revision);
  if (!pending || !environment.ARTIFACTS) return null;
  const moved = await hostUpdateRef(environment, index, repo, pending.branch, pending.base, revision);
  if (moved === "ok") {
    using artifacts = await environment.ARTIFACTS.get(repo);
    const { remote } = await artifacts.info();
    const write = await artifacts.createToken("write", 60);
    try { await updateRef(remote, write.plaintext, candidateRef(revision), revision, zero); }
    finally { await artifacts.revokeToken(write.plaintext).catch(() => false); }
  }
  console.info("[artifacts-gate] pending merge", { repo, revision, ...pending, moved });
  return { ...pending, revision, moved };
};
