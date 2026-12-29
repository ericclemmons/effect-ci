// The protected branch's merge queue: pushes take a place in line instead of
// racing. Each queued commit is stacked on the one ahead of it (the host rebases
// it there when the pusher built on something older), and gets its own run, so
// checks replay from receipts and steps without receipts (deploys) run. The queue
// lands entries in order with a compare-and-swap. A failed entry leaves the line;
// everything behind it is rebuilt without it.
//
// A branch without a queue (`CI.mergeQueue` provides one) goes the same way, one push at a time: it is
// rebased, but no run comes before it lands. The branch's own run checks it.
//
// One queue per repository and branch: a Durable Object in the host
// (branch-object.ts), or in memory for tests.
import type * as CIInternal from "@effect-ci/ci/internal";
import type { WorkflowParameters } from "@effect-ci/github-cloudflare";
import { answeredLines, passedInQueue, branchHead, repositoryAt, type Later, dropCandidate, landGated, queueRef, rebased, runPhase, startLandedRun, startQueueRun, updateRef,
  type Answered, type AnsweredBy, type ArtifactsEnvironment, type RunIndex } from "./artifacts-push.ts";
import { contains, rebase, writePack } from "./rebase.ts";
import type { Calls } from "./timed-calls.ts";

const zero = "0".repeat(40);
const short = (value: string) => value.slice(0, 7);
/** How long a step of the queue took, for the pusher. */
const since = (started: number) => `${((Date.now() - started) / 1000).toFixed(1)} s`;
/** Why a push doesn't land when Artifacts lacks an object it must have. */
export const unreadable = (branch: string, what: string) => `can't land: the host couldn't read ${branch}'s files (${what}); fetch, rebase and push again`;

export interface QueueEntry {
  readonly id: string;
  /** What the pusher saw the branch at, and what they pushed. */
  readonly before: string;
  readonly after: string;
  /** The commit it is stacked on, the commit that stacking built, and that commit's run. */
  onto?: string;
  built?: string;
  runId?: string;
  /** No check would run for it: `runId` is the earlier green run that answers it. */
  answered?: AnsweredBy;
  /** The branch has no queue: this has no `runId`, and no check ran for it before it landed. */
  first?: true;
  /** When it fails, those behind it are refused too (`afterFailure: "stop"`). */
  stops?: true;
  /** The path it conflicts on with the queue ahead, while it waits for that to land. */
  blocked?: string;
  /** The run ahead that it was told waits for an approval. */
  waitingOn?: string;
  /** The entry ahead that failed: what it was checked on is gone, and it was not told yet. */
  failedAhead?: { readonly after: string; readonly built: string };
  /** It passed, and the branch is about to move to `built`. Saved first: should this Object restart, the rest of that landing still happens. */
  landing?: true;
  readonly lines: string[];
  done?: QueueOutcome;
}

/** Landed (as `landed`, maybe another commit than the one pushed), or refused and why. */
export type QueueOutcome = { readonly landed: string; /** The branch has no run of it: an earlier one answers. */ readonly answered?: true; /** What answered it: the queue's earlier pass and main's, or main's alone after a queue run. */ readonly by?: AnsweredBy } | { readonly error: string; readonly runId?: string };

export interface QueueState { readonly entries: QueueEntry[]; readonly done: QueueEntry[] }

export interface QueueStatus {
  readonly lines: ReadonlyArray<string>;
  readonly seen: number;
  readonly runId?: string;
  readonly done?: QueueOutcome;
}

export interface QueueWait { readonly following?: string | undefined; readonly ms: number }

/** What the Git endpoint calls: a Durable Object stub, or a BranchQueue itself. */
export interface MergeQueue {
  enqueue(push: { readonly before: string; readonly after: string }): Promise<{ readonly id: string }>;
  /** `wait`: with no news for a push that follows this run, answer only once there is, or after `ms`. */
  poll(id: string, seen: number, wait?: QueueWait): Promise<QueueStatus>;
  /** Whether an entry waits for `run`. With `as`, it waits for that one from now on: the same commit, run again (run-again.ts). */
  rerun(run: string, as?: string): Promise<boolean>;
}

export interface QueueStore {
  load(): Promise<QueueState | undefined>;
  save(state: QueueState): Promise<void>;
}

export interface QueueDependencies {
  readonly environment: ArtifactsEnvironment & { readonly ARTIFACTS: Artifacts };
  readonly workflow: Workflow<WorkflowParameters>;
  readonly index?: RunIndex;
  readonly answered?: Answered;
  /** The queue that the `ci.ts` the default branch is at provides for this branch, or undefined for none. `head`: where this branch is;
   * `pushed`: what wants to land, which has a say only in a repository without a commit. Without this, or an answer: a queue as by default. */
  readonly settings?: (at: { readonly head?: string; readonly pushed: string }) => Promise<CIInternal.MergeQueueSettings | undefined>;
  /** Whether that `ci.ts` has a `MergeQueue` handler all the same, which then never runs. */
  readonly unused?: () => Promise<boolean>;
  readonly repo: string;
  readonly branch: string;
  /** Where a run's page is, for the pushers waiting behind it. */
  readonly runUrl?: (instanceId: string) => string;
  /** Keeps the queue's Object alive for what a landed push doesn't wait for. */
  readonly later?: Later | undefined;
  /** Names the landing's own push in the queue's calls. */
  readonly calls?: Calls;
  /** How often a pusher's poll may also move the queue. Default 1 s (local hosts have nothing else). */
  readonly pollTickMs?: number;
}

/** How long the branch may be where a push on its way found it. */
const aheadMs = 10_000;
/** How long another branch's queue is as last read: the default branch's `ci.ts` may change it. */
const settingsMs = 10_000;
/** The repository, opened for the move that comes next. */
type Opened = Promise<Awaited<ReturnType<Artifacts["get"]>> | undefined>;
type Built = { readonly built: string } | { readonly error: string } | { readonly conflict: string };

export class BranchQueue implements MergeQueue {
  readonly #dependencies: QueueDependencies;
  readonly #store: QueueStore;
  #state: QueueState | undefined;
  #busy: Promise<unknown> = Promise.resolve();
  #ticked = 0;
  readonly #passed = new Set<string>();
  /** Where the repository is: the same for as long as it exists. */
  #remote: string | undefined;
  /** Where the branch is, read while a push was on its way: for the queue's next look, and only while nothing moved it since. */
  #ahead: { readonly at: number; readonly read: Promise<{ readonly remote: string; readonly head?: string | undefined } | undefined> } | undefined;
  #kept: { readonly head: string; readonly at: number; readonly settings: CIInternal.MergeQueueSettings | undefined } | undefined;
  /** Each time the state may have changed, and who waits for the next. */
  #changes = 0;
  readonly #waiting = new Set<() => void>();

  constructor(dependencies: QueueDependencies, store: QueueStore) {
    this.#dependencies = dependencies;
    this.#store = store;
  }

  /** One change at a time: a Durable Object's calls interleave at every await. */
  #exclusive<T>(work: (state: QueueState) => Promise<T>): Promise<T> {
    return this.#read(async state => {
      const result = await work(state);
      await this.#store.save(state);
      this.#changes++;
      for (const wake of [...this.#waiting]) wake();
      return result;
    });
  }

  /** In turn, as everything else, but it changes and saves nothing. */
  #read<T>(work: (state: QueueState) => T | Promise<T>): Promise<T> {
    const next = this.#busy.then(async () => work(await this.#load()));
    this.#busy = next.catch(() => undefined);
    return next;
  }

  /** The state may have changed since `changes`, or `ms` went by. */
  async #change(changes: number, ms: number) {
    if (this.#changes !== changes) return;
    await new Promise<void>(resolve => {
      const wake = () => { clearTimeout(timer); this.#waiting.delete(wake); resolve(); };
      const timer = setTimeout(wake, ms);
      this.#waiting.add(wake);
    });
  }

  async #load(): Promise<QueueState> { return this.#state ??= await this.#store.load() ?? { entries: [], done: [] }; }

  /** Loads the queue for a push that is on its way, and reads where the branch is. */
  async wake(): Promise<void> {
    const { environment, repo, branch } = this.#dependencies;
    const ahead = this.#ahead = { at: Date.now(), read: repositoryAt(environment.ARTIFACTS, repo, `refs/heads/${branch}`).catch(() => undefined) };
    await Promise.all([this.#read(() => undefined), ahead.read]);
  }

  /** What `wake` read, once, for a queue in which nothing runs yet. An old answer costs a check on the wrong commit, never
   * a landing: the move itself finds out whether the branch is still there. */
  async #readAhead(state: QueueState) {
    const ahead = this.#ahead;
    this.#ahead = undefined;
    if (!ahead || Date.now() - ahead.at > aheadMs || state.entries.some(entry => entry.runId)) return undefined;
    const read = await ahead.read;
    // No commit there may mean that it couldn't be read.
    return read?.head ? read : undefined;
  }

  /** A run's own word that it passed, before its instance reads complete. In memory: lost, the
   * queue asks for the instance's state as ever. */
  passed(runId: string) { this.#passed.add(runId); }

  async rerun(run: string, as?: string) {
    return this.#exclusive(async state => {
      const entry = state.entries.find(entry => entry.runId === run);
      if (entry && as) entry.runId = as;
      return !!entry;
    });
  }

  /** Whether anything still waits: the host keeps an alarm while it does. */
  async pending() {
    return this.#read(state => state.entries.length > 0);
  }

  async enqueue(push: { readonly before: string; readonly after: string }) {
    const id = crypto.randomUUID();
    // The same commit again (a pusher who gave up and pushed again) follows the entry already in line.
    const queued = await this.#exclusive(async state => {
      const same = state.entries.find(entry => entry.after === push.after || entry.built === push.after);
      if (same) return same.id;
      const entry: QueueEntry = { id, before: push.before, after: push.after, lines: [] };
      const ahead = state.entries.length;
      entry.lines.push(ahead ? `queued for ${this.#dependencies.branch}: ${ahead} ahead of ${short(push.after)}` : `queued for ${this.#dependencies.branch}: first in line`);
      state.entries.push(entry);
      return id;
    });
    await this.tick(true);
    return { id: queued };
  }

  async poll(id: string, seen: number, wait?: QueueWait): Promise<QueueStatus> {
    const until = Date.now() + (wait?.ms ?? 0);
    await this.tick(false, this.#dependencies.pollTickMs);
    for (;;) {
      const [status, changes] = await this.#read((state): readonly [QueueStatus, number] => {
        const entry = state.entries.find(entry => entry.id === id) ?? state.done.find(entry => entry.id === id);
        if (!entry) return [{ lines: [], seen, done: { error: "the merge queue lost this push; push again" } }, this.#changes];
        return [{ lines: entry.lines.slice(seen), seen: entry.lines.length, ...(entry.runId && !entry.answered ? { runId: entry.runId } : {}),
          ...(entry.done ? { done: entry.done } : {}) }, this.#changes];
      });
      const left = until - Date.now();
      if (left <= 0 || status.done || status.lines.length || status.runId && status.runId !== wait?.following) return status;
      await this.#change(changes, left);
    }
  }

  /** Land what passed at the front, in order; stack and start what is behind it. */
  async tick(force = false, everyMs = 1000) {
    // Many pushers poll the same queue: one pass a second is enough.
    if (!force && Date.now() - this.#ticked < everyMs) return;
    this.#ticked = Date.now();
    await this.#exclusive(state => this.#advance(state));
  }

  /** `at`: what the pass before this one just read. The branch only moves from the head it is said to be at, so an old one moves nothing. */
  async #advance(state: QueueState, at?: { readonly remote: string; readonly head: string; readonly opened?: Opened | undefined }) {
    const { environment, workflow, index, repo, branch, answered, later } = this.#dependencies;
    if (!state.entries.length) return;
    const [front] = state.entries;
    // One that passed lands on the commit it was checked on, or not at all: the move itself finds out whether the branch is still there.
    const passed = this.#remote && front?.onto && front.runId && !front.landing && (front.answered || this.#passed.has(front.runId)) ? { remote: this.#remote, head: front.onto } : undefined;
    const known = at ?? passed ?? await this.#readAhead(state) ?? await repositoryAt(environment.ARTIFACTS, repo, `refs/heads/${branch}`);
    this.#remote = known.remote;
    let head = known.head ?? zero;
    // Candidate refs that have done their job, dropped before anyone hears the outcome.
    const cleanup: Promise<unknown>[] = [];
    // The ones of a commit that landed go at once too, but nobody waits: its commit is on the branch, or was rebased onto it.
    const drop = (revision: string, landed = false) => {
      const dropped = dropCandidate(environment, repo, branch, revision).catch(() => undefined);
      if (landed && later) later(dropped); else cleanup.push(dropped);
    };
    const finish = (entry: QueueEntry, outcome: QueueOutcome) => {
      entry.done = outcome;
      if (entry.runId) this.#passed.delete(entry.runId);
      state.entries.splice(state.entries.indexOf(entry), 1);
      state.done.unshift(entry);
      state.done.splice(200);
      drop(entry.after, "landed" in outcome);
      if (entry.built && entry.built !== entry.after) drop(entry.built, "landed" in outcome);
    };

    // Land from the front, in order. A pushed commit already on the branch is done.
    for (let entry = state.entries[0]; entry; entry = state.entries[0]) {
      // Moved there by this queue, which then stopped: the branch's own run wasn't started, or it isn't known.
      const moved = !!entry.landing && entry.built === head;
      if (entry.after === head && !moved) { finish(entry, { landed: head }); continue; }
      if (!entry.runId && !entry.first || entry.onto !== head && !moved) break;
      const outcome = moved || entry.answered || !entry.runId || this.#passed.has(entry.runId) ? "passed" : await runPhase(workflow, entry.runId);
      if (outcome === "waiting" && entry.runId) {
        const url = this.#dependencies.runUrl?.(entry.runId) ?? entry.runId;
        for (const behind of state.entries.slice(1)) {
          if (behind.waitingOn === entry.runId) continue;
          behind.waitingOn = entry.runId;
          behind.lines.push(`waiting: ${short(entry.built!)} ahead waits for approval at ${url}`);
        }
      }
      if (outcome === "running" || outcome === "waiting") break;
      if (outcome === "failed") {
        entry.lines.push(`✗ ${branch} was not updated: ${short(entry.built!)} did not pass`);
        // Their checks ran on top of it: any failure they saw may be this one's.
        for (const behind of state.entries.slice(1)) {
          if (behind.runId) behind.failedAhead = { after: entry.after, built: entry.built! };
          if (entry.stops) finish(behind, { error: `${short(entry.built!)} ahead did not pass, and this queue stops then; push again` });
        }
        finish(entry, { error: "checks failed", ...(entry.runId ? { runId: entry.runId } : {}) });
        continue; // Whatever was stacked on it is rebuilt below.
      }
      if (moved) await index?.setLanded?.(repo, branch, head, entry.first);
      else { entry.landing = true; await this.#store.save(state); }
      const moving = Date.now(), landed = moved ? "ok" : await landGated(environment, index, repo, branch, head, entry.built!, this.#dependencies.calls, at?.opened, entry.first);
      // Read before this move ended: it says nothing about where the branch is now.
      this.#ahead = undefined;
      if (landed === "moved") { head = await branchHead(environment, repo, branch); continue; }
      if (landed !== "ok") { finish(entry, { error: `storage refused the update: ${landed}` }); continue; }
      head = entry.built!;
      entry.lines.push(`✓ ${branch} → ${short(head)} (${since(moving)})`);
      // Its run checked it as a MergeQueue event; now that it is on the branch, the branch's own run.
      // For the next push, which then doesn't wait for it.
      const reads = this.#settings(head, head);
      if (later) later(reads);
      const asked = Date.now(), landedRun = await startLandedRun(environment, workflow, index, repo, branch, head, answered, known);
      // It stays in line: the next pass starts it.
      if (!landedRun) { entry.lines.push(`could not start ${branch}'s run of ${short(head)}; trying again`); await Promise.all(cleanup); return; }
      const none = landedRun && "answered" in landedRun ? landedRun.answered : undefined;
      // Names no other commit: this one's own queue run passed, or each check passed for one that may differ.
      if (none) entry.lines.push(...answeredLines(`${short(head)} on ${branch}`, entry.answered || entry.first && none.why !== passedInQueue ? none : { ...none, why: entry.first ? "already passed" : passedInQueue }, ` (${since(asked)})`, entry.lines));
      // The push sums up every check that counts for it: main's own (a deploy) too, answered here. After a queue run
      // that ran checks, main's answer alone: the push already shows the ones that ran, and keeps them as ran.
      const by = entry.answered && none ? { ...entry.answered, reused: [...entry.answered.reused ?? [], ...(none.reused ?? []).filter(({ check }) => !entry.answered!.reused?.some(said => said.check === check))] } : entry.answered ?? none;
      finish(entry, { landed: head, ...(none ? { answered: true as const, ...(by ? { by } : {}) } : {}) });
    }

    // Stack: each entry on the one ahead of it. Only the front `depth` entries run.
    let onto = head, opened: Opened | undefined;
    const next = state.entries[0];
    if (!next) { await Promise.all(cleanup); return; }
    const settings = await this.#settings(head, next.after), first = !settings && !next.runId;
    for (const entry of [...state.entries].slice(0, settings?.concurrency ?? 8)) {
      if (entry.runId && entry.onto === onto) { onto = entry.built!; continue; }
      const stale = entry.built;
      const result = await this.#build(onto, entry);
      // A conflict with commits that have not landed may go away if they fail: wait for them.
      // Only a conflict with the branch itself refuses the push.
      if ("conflict" in result && onto !== head) {
        if (entry.blocked !== result.conflict) entry.lines.push(`waiting: ${result.conflict} conflicts with the queue ahead; deciding when it lands`);
        entry.blocked = result.conflict;
        break;
      }
      if ("conflict" in result) {
        const error = `conflicts with ${branch} (${short(onto)}) in ${result.conflict}; fetch, rebase and push again`;
        entry.lines.push(`✗ ${short(entry.after)} ${error}`);
        finish(entry, { error });
        continue;
      }
      if ("error" in result) {
        entry.lines.push(`✗ ${short(entry.after)} ${result.error}`);
        finish(entry, result);
        continue;
      }
      if (stale && stale !== entry.after && stale !== result.built) drop(stale);
      // Everything it pushed is there already. Ahead in the queue: it lands, or not, with that.
      if (result.built === onto) {
        delete entry.runId; delete entry.built; delete entry.onto;
        if (onto !== head) continue;
        entry.lines.push(`✓ ${branch} already has ${short(entry.after)}`);
        finish(entry, { landed: head });
        continue;
      }
      const asked = Date.now();
      if (index) await rebased(index, repo, entry.after, result.built);
      // Only opened: the token that may move the branch is made once the pass was found.
      if (answered && entry === state.entries[0]) opened = environment.ARTIFACTS.get(repo).catch(() => undefined);
      // Nothing to wait for. What is behind it takes its turn once it landed.
      if (first && entry === state.entries[0]) {
        Object.assign(entry, { onto, built: result.built, first: true });
        delete entry.landing;
        entry.lines.push(`${result.built === entry.after ? `landing ${short(entry.after)} on ${branch} (${onto === zero ? "nothing yet" : short(onto)})` : `rebased ${short(entry.after)} onto ${short(onto)} (${branch}) as ${short(result.built)}`}: its checks run once it landed`);
        if (await this.#dependencies.unused?.().catch(() => false)) entry.lines.push(`ci.ts says what to check in a merge queue, and provides none: with a CI.mergeQueue for ${branch} a commit whose checks fail stays off it`);
        break;
      }
      delete entry.first; delete entry.stops;
      if (settings?.afterFailure === "stop") entry.stops = true;
      const run = await startQueueRun(environment, workflow, index, repo, branch, result.built, answered, known);
      if (!run) { entry.lines.push(`could not start the run of ${short(result.built)}; trying again`); break; }
      Object.assign(entry, { onto, built: result.built, runId: run.instanceId });
      delete entry.answered; delete entry.landing;
      if (entry.failedAhead) {
        const { after, built } = entry.failedAhead, pushed = short(entry.after);
        entry.lines.push(`${short(built)} ahead did not land; ${await this.#contains(entry, after)
          ? `${pushed} contains it: checking ${pushed} again` : `checking ${pushed} again without it`}`);
        delete entry.failedAhead;
      }
      entry.lines.push(result.built === entry.after
        ? `checking ${short(entry.after)} on ${onto === head ? branch : "the queue ahead"} (${onto === zero ? "nothing yet" : short(onto)})`
        : `rebased ${short(entry.after)} onto ${short(onto)}${onto === head ? ` (${branch})` : " (the queue ahead)"} as ${short(result.built)}; checking it`);
      if ("answered" in run) {
        entry.answered = run.answered;
        entry.lines.push(...answeredLines(short(result.built), run.answered, ` (${since(asked)})${run.answered.link ? `: ${this.#dependencies.runUrl?.(run.answered.link) ?? run.answered.link}` : ""}`));
      }
      onto = result.built;
    }
    await Promise.all(cleanup);
    // Nothing to wait for: it lands now.
    try {
      if ((state.entries[0]?.answered || state.entries[0]?.first) && state.entries[0].onto === head) await this.#advance(state, { remote: known.remote, head, opened });
    } finally { void opened?.then(artifacts => artifacts?.[Symbol.dispose]?.()); }
  }

  /** This branch's queue, or undefined for none. By the commit that is there, never by the one that wants to land: a push can't free
   * itself from the checks. */
  async #settings(head: string, pushed: string): Promise<CIInternal.MergeQueueSettings | undefined> {
    const read = this.#dependencies.settings;
    if (!read) return {};
    if (this.#kept?.head === head && Date.now() - this.#kept.at < settingsMs) return this.#kept.settings;
    try {
      const settings = await read({ ...(head === zero ? {} : { head }), pushed });
      this.#kept = { head, at: Date.now(), settings };
      return settings;
    } catch (error) { console.warn("[merge-queue] checks first", String(error)); return {}; }
  }

  /** Whether `entry` was pushed on top of `commit`, so brings it along. */
  async #contains(entry: QueueEntry, commit: string) {
    using artifacts = await this.#dependencies.environment.ARTIFACTS.get(this.#dependencies.repo);
    // Awaited here: the handle closes on return, and a closed one refuses the next read.
    return await contains(artifacts, commit, entry.before, entry.after);
  }

  /** The commit to check for `entry` on top of `onto`: the pushed commit itself when
   * it already is on top, or the host's rebase of it, parked on a candidate ref. */
  async #build(onto: string, entry: QueueEntry): Promise<Built> {
    // No branch to rebase onto (none yet, or the host took back a raw push that created it): the
    // pushed commit lands as it is, with its history, once its own run passes. A rebase onto
    // nothing wrote a commit on `parent 0000…`, refused by Artifacts as a missing object.
    if (onto === entry.before || onto === zero) return { built: entry.after };
    const { environment, repo } = this.#dependencies;
    using artifacts = await environment.ARTIFACTS.get(repo);
    const rebased = await rebase(artifacts, onto, entry.before, entry.after);
    if (rebased.kind === "conflict")
      return { conflict: rebased.path };
    if (rebased.kind === "not-fast-forward") return { error: `is not a fast-forward of ${short(entry.before)}` };
    if (rebased.kind === "unreadable") return { error: unreadable(this.#dependencies.branch, rebased.what) };
    // Nothing to store: the pushed commit already is on top of `onto`, or all of it is there already (a tree it
    // merged on the way needs no candidate ref: nothing would drop it).
    if (rebased.objects.size === 0 || rebased.head === onto) return { built: rebased.head };
    const { remote } = await artifacts.info();
    const write = await artifacts.createToken("write", 120);
    const pushed = await updateRef(remote, write.plaintext, queueRef(this.#dependencies.branch, rebased.head), zero, rebased.head, fetch, await writePack(rebased.objects.values()));
    // Already parked by an earlier pass of the same rebase.
    if (pushed !== "ok" && !/stale|exists/.test(pushed)) return { error: `could not store its rebase: ${pushed}` };
    return { built: rebased.head };
  }
}

/** The end of a run: its deploy credentials are revoked, and only then does anything land: a commit
 * pushed straight to Artifacts (`land`), or its queue's entry, told that it passed. One whose
 * revocation fails does not land: it says nothing, and its instance reads errored. */
export const settleRun = async ({ passed, revoke, land, nudge }: {
  readonly passed: boolean;
  readonly revoke: () => Promise<unknown>;
  readonly land?: () => Promise<unknown>;
  readonly nudge: (passed: boolean) => Promise<unknown>;
}) => {
  try { await revoke(); }
  catch (error) {
    await nudge(false);
    if (passed) throw Error(`Its checks passed, but its deploy credentials could not be revoked, so it does not land: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    throw error;
  }
  try { if (passed) await land?.(); }
  catch (error) { await nudge(false); throw error; }
  await nudge(passed);
};

/** Queues in this process, one per repository and branch: tests and local hosts. */
export const memoryQueues = (dependencies: Omit<QueueDependencies, "repo" | "branch" | "settings"> & {
  readonly settings?: (repo: string, branch: string, ...at: Parameters<NonNullable<QueueDependencies["settings"]>>) => ReturnType<NonNullable<QueueDependencies["settings"]>> }) => {
  const queues = new Map<string, BranchQueue>();
  return (repo: string, branch: string): MergeQueue => {
    const key = `${repo}\n${branch}`;
    let queue = queues.get(key);
    if (!queue) {
      let saved: QueueState | undefined;
      const { settings, ...rest } = dependencies;
      queue = new BranchQueue({ ...rest, ...(settings ? { settings: at => settings(repo, branch, at) } : {}), repo, branch }, { load: async () => saved, save: async state => { saved = state; } });
      queues.set(key, queue);
    }
    return queue;
  };
};
