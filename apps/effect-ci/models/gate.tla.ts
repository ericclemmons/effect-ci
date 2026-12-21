// Model of the protected default branch (GATE-1; VERIFY-1 found the holes this closes):
//   ../src/merge-queue.ts        (BranchQueue.#advance: land from the front with CAS, stack the rest)
//   ../src/artifacts-push.ts     (gateRawPush, trustedBase, startQueueRun, landPendingMerge, landGated, host moves)
//   ../src/deploy-credentials.ts (runEnvironment: a token only for a landed commit's main run)
//   ../src/repository-schedule.ts (startScheduledRun: only a landed head)
// Commits are a linear chain A <- B <- C, so every raw push and queue entry is a fast-forward.
// A also reads as no branch at all (all zeros, before main exists): since gateCreate, a push that
// creates main is taken back (to nothing) and gated exactly like one from a commit, so one model
// covers both. The create-ungated mutant reads A as all zeros and puts the old pass-through back.
// Async functions are split where another handler can interleave (the CAS, the event delivery).
// Every ref move (raw or the host's) delivers an event later, in any order.

type C = "A" | "B" | "C";
type Run = "none" | "running" | "passed" | "failed";
type Event = { readonly before: C; readonly after: C; readonly raw: boolean };

let main: C = "A";
/** The fix: a raw push that creates main (its event's `before` is all zeros) is gated like any other. */
const gateCreate = true;
/** Each commit's MergeQueue run (queueRunId), apart from its push runs (artifactsRunId). */
let queueRun: { A: Run; B: Run; C: Run } = { A: "passed", B: "none", C: "none" };
/** A feature branch's Push run of the commit: it checks another event and lands nothing. */
let featureRun: { A: Run; B: Run; C: Run } = { A: "none", B: "none", C: "none" };
/** index.landed: the host moved the branch to it after its MergeQueue run passed. */
let landed: { A: boolean; B: boolean; C: boolean } = { A: true, B: false, C: false };
/** Whether a run as refs/heads/main of the commit got CLOUDFLARE_API_TOKEN (and main's receipts). */
let cred: { A: boolean; B: boolean; C: boolean } = { A: true, B: false, C: false };
let scheduledCred: { A: boolean; B: boolean; C: boolean } = { A: false, B: false, C: false };
let pushed: { A: boolean; B: boolean; C: boolean } = { A: true, B: false, C: false };
/** Ref-move events not yet dispatched (cf.artifacts.repo.pushed). */
let events: Event[] = [];
/** index.pendingMerge: the base a taken-back raw push lands on. */
let pending: { A: C | null; B: C | null; C: C | null } = { A: null, B: null, C: null };
/** index host moves: one record per move (before → after), taken by its own event. */
let moves: string[] = [];
/** The merge queue: FIFO of pushed commits, and the order it landed them in. */
let queue: C[] = [];
let queueLanded: C[] = [];
let enqOrder: C[] = [];
let queued: { A: boolean; B: boolean; C: boolean } = { A: false, B: false, C: false };

const parent = (c: C): C => (c === "C" ? "B" : "A");
const rank = (c: C) => (c === "A" ? 0 : c === "B" ? 1 : 2);
/** descends(revision, ancestor) on the chain. */
const descends = (revision: C, ancestor: C) => rank(ancestor) <= rank(revision);
/** A run as refs/heads/main of `c`: runEnvironment gives the token only to a landed commit. */
const mainRun = (c: C) => { if (landed[c]) cred[c] = true; };
/** startQueueRun: reuses only the commit's own MergeQueue run, unless it failed. */
const startQueueRun = (c: C) => { if (queueRun[c] === "none" || queueRun[c] === "failed") queueRun[c] = "running"; };
/** hostUpdateRef: record the move, then CAS; a refused move is forgotten. */
const hostMove = (before: C, after: C): boolean => {
  if (main !== before) return false;
  moves = [...moves, before + after];
  main = after;
  events = [...events, { before, after, raw: false }];
  return true;
};
/** landGated + startLandedRun. */
const land = (base: C, c: C): boolean => {
  if (!hostMove(base, c)) return false;
  landed[c] = true;
  mainRun(c);
  return true;
};
const trustedBase = (before: C): C => {
  const p1 = pending[before];
  if (p1 === null) return before;
  const p2 = pending[p1];
  return p2 === null ? p1 : p2;
};

// ── Developers ────────────────────────────────────────────────────────────────

/** A plain `git push` straight to Artifacts with a write token: Artifacts cannot refuse it. */
export const rawPush = (to: "B" | "C") => {
  if (parent(to) !== main || pushed[to]) return;
  pushed[to] = true;
  events = [...events, { before: main, after: to, raw: true }];
  main = to;
};
export const featurePush = (c: "B" | "C") => { if (featureRun[c] === "none") featureRun[c] = "running"; };
export const featurePass = (c: "B" | "C") => { if (featureRun[c] === "running") featureRun[c] = "passed"; };
/** git push to the host's endpoint for main: enqueued (git-endpoint.ts gate). */
export const enqueue = (c: "B" | "C") => {
  if (queued[c] || landed[c]) return;
  queued[c] = true;
  queue = [...queue, c];
  enqOrder = [...enqOrder, c];
};
/** POST /runs as refs/heads/main: remoteRunAllowed refuses an unlanded commit; the Workflow decides the token anyway. */
export const postMainRun = (c: "B" | "C") => { mainRun(c); };

// ── MergeQueue runs finish ────────────────────────────────────────────────────

/** EffectCIWorkflow.run: a passing MergeQueue run lands its pending raw push (landPendingMerge). */
export const pass = (c: "B" | "C") => {
  if (queueRun[c] !== "running") return;
  queueRun[c] = "passed";
  const base = pending[c];
  if (base === null) return;
  pending[c] = null;
  if (land(base, c)) return;
  if (main !== c && descends(c, main)) land(main, c);
};
export const fail = (c: "B" | "C") => { if (queueRun[c] === "running") queueRun[c] = "failed"; };

// ── Host: an Artifacts push event for main (dispatchArtifactsPush → gateRawPush) ──

export const dispatch = (i: 0 | 1 | 2 | 3 | 4 | 5) => {
  const e = events[i];
  if (e === undefined) return;
  events = events.filter((_, j) => j !== i);
  const move = e.before + e.after;
  // The host's own move: it already started what that move needs.
  if (moves.includes(move)) { moves = moves.filter(m => m !== move); return; }
  const c = e.after;
  // Without the fix (A read as all zeros): a push that creates main passed through, and ran as main.
  if (!gateCreate && e.before === "A") { mainRun(c); return; }
  // A commit its MergeQueue run passed (or the host landed): the push is a landing, if main is still there.
  if (queueRun[c] === "passed" || landed[c]) {
    if (main === c) { landed[c] = true; mainRun(c); }
    return;
  }
  const base = trustedBase(e.before);
  pending[c] = base;
  hostMove(c, base); // the take-back; refused when main moved again (that push's own event takes it back)
  startQueueRun(c);
};

// ── Host: a repository schedule fires ───────────────────────────────────────────

export const scheduleTick = () => { if (landed[main]) scheduledCred[main] = true; };

// ── Host: the merge queue (BranchQueue.#advance), one tick, front entry only ─────

export const queueTick = () => {
  const front = queue[0];
  if (front === undefined) return;
  if (main === front) { queue = queue.slice(1); return; }
  if (parent(front) !== main) return; // stacked on a head that moved: rebuilt later
  if (queueRun[front] === "none") { startQueueRun(front); return; }
  if (queueRun[front] === "running") return;
  if (queueRun[front] === "failed") { queue = queue.slice(1); return; }
  if (land(main, front)) { queueLanded = [...queueLanded, front]; queue = queue.slice(1); }
};

// ── Invariants ────────────────────────────────────────────────────────────────

/** A raw push moves main before the host hears of it: main may be at an unchecked commit only
 * while that push's own event is still undelivered. Otherwise main is at a commit that passed. */
export const mainOnlyAtPassedCommits = () =>
  landed[main] || queueRun[main] === "passed" || events.some(e => e.raw && e.after === main);
/** The queue checks a commit as a MergeQueue run before anything lands it. */
export const landsOnlyMergeQueueRuns = () => (["B", "C"] as const).every(c => !landed[c] || queueRun[c] === "passed");
/** A deploy token (and main's receipt namespace) only for a commit the host landed after it passed. */
export const noCredentialBeforeLanding = () => (["B", "C"] as const).every(c => !cred[c] || (landed[c] && queueRun[c] === "passed"));
export const noScheduledCredentialBeforeLanding = () => (["B", "C"] as const).every(c => !scheduledCred[c] || landed[c]);
/** The queue lands in the order pushes joined it. */
export const fifoLanding = () => queueLanded.every((c, i) => enqOrder.filter(e => queueLanded.includes(e))[i] === c);
