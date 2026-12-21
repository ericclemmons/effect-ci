// The stacking merge queue alone: apps/effect-ci/src/merge-queue.ts BranchQueue.#advance (af444ada).
// Three pushes 1, 2, 3, each a change that may be bad (fails its checks wherever it lands).
// A build is the change stacked on what is ahead: its content is the landed head plus the entries
// ahead, written as a string of entry digits ("12" = main with 1 then 2). Checks are deterministic
// over content: a run passes exactly when no bad change is in it (model assumption).
// #exclusive serializes every #advance, so one tick is one action; runs finish concurrently.

type E = "1" | "2" | "3";
type Run = "none" | "running" | "passed" | "failed";

/** Which changes are bad: every combination is an initial state. */
let bad: { "1": boolean; "2": boolean; "3": boolean };
/** Two good changes that break only together (a semantic conflict): every choice is an initial state. */
let clash: "none" | "12" | "13" | "23";
/** Main's content: the entries landed, in landing order. */
let main = "";
let queue: E[] = [];
let enqueued = "";
/** Per entry: the content its current build was stacked on (`onto`), and its run. null: no runId. */
let onto: { "1": string | null; "2": string | null; "3": string | null } = { "1": null, "2": null, "3": null };
let run: { "1": Run; "2": Run; "3": Run } = { "1": "none", "2": "none", "3": "none" };
let done: { "1": boolean; "2": boolean; "3": boolean } = { "1": false, "2": false, "3": false };
const depth = 2;

const hasBad = (content: string) =>
  (bad["1"] && content.includes("1")) || (bad["2"] && content.includes("2")) || (bad["3"] && content.includes("3")) ||
  (clash !== "none" && content.includes(clash[0]!) && content.includes(clash[1]!));

export const enqueue = (e: E) => {
  if (done[e] || enqueued.includes(e)) return;
  enqueued = enqueued + e;
  queue.push(e);
};

/** A run finishes: deterministic over the content it checked (onto + the entry). */
export const finish = (e: E) => {
  const base = onto[e];
  if (run[e] !== "running" || base === null) return;
  run[e] = hasBad(base + e) ? "failed" : "passed";
};

export const advance = () => {
  if (queue.length === 0) return;
  // Land from the front, in order (:152-179).
  while (queue.length > 0) {
    const front = queue[0]!;
    if (onto[front] === null || onto[front] !== main) break; // (:154)
    if (run[front] === "running") break; // (:164)
    queue.shift();
    done[front] = true;
    if (run[front] === "passed") main = main + front; // landGated CAS head → built (:170-178)
    onto[front] = null;
  }
  // Stack: each entry on the one ahead; only the front `depth` run (:182-213).
  let base = main;
  let i = 0;
  while (i < queue.length && i < depth) {
    const entry = queue[i]!;
    if (onto[entry] !== base) {
      // Rebuild on the new base: a new run (startQueueRun on the new commit, :206-208).
      onto[entry] = base;
      run[entry] = "running";
    }
    base = base + entry;
    i = i + 1;
  }
};

/** Main never holds a bad change (the gate). */
export const mainHasNoBadChange = () => !hasBad(main);
/** Changes land in push order: main's content is a subsequence of the enqueue order. */
export const landsInOrder = () =>
  main.length < 2 || enqueued.indexOf(main[0]!) < enqueued.indexOf(main[1]!) &&
  (main.length < 3 || enqueued.indexOf(main[1]!) < enqueued.indexOf(main[2]!));
/** Every good change that was pushed and finished landed: one bad change ahead does not drop it. */
export const goodChangesLand = () =>
  (["1", "2", "3"] as const).every(e => !done[e] || bad[e] || main.includes(e) || (clash !== "none" && clash.includes(e)));
