// Input-based supersession (packages/cloudflare/src/branch-supersede.ts runSuperseded / reusedResult /
// waitFor). One check, two files a and b, on one branch. Run R1 runs the check on commit 1;
// commit 2 lands while it runs; run R2 for commit 2 then decides: reuse, wait, or run.
// Model assumption: a check's result is a function of the files it really reads (the tracer is complete).

type Who = "none" | "R1" | "R2";
type State = "none" | "running" | "passed" | "cancelled";

/** What the check really reads (on both commits), and the prediction (its last trace on the branch). */
let readsA: boolean;
let readsB: boolean;
let predicted: "none" | "a" | "b" | "ab";
/** What commit 2 changed. */
let changesA: boolean;
let changesB: boolean;
/** The protected default branch? */
let isProtected: boolean;

let r1: State = "none";
let pushed = false;
let r2: "none" | "reused" | "waiting" | "ran" = "none";

const realOverlap = () => (readsA && changesA) || (readsB && changesB);
const predictedOverlap = () =>
  predicted === "none" || ((predicted === "a" || predicted === "ab") && changesA) || ((predicted === "b" || predicted === "ab") && changesB);

export const startR1 = () => { if (r1 !== "none") return; r1 = "running"; };
export const push2 = () => { if (pushed) return; pushed = true; };

/** R1's watcher sees commit 2 (runSuperseded :440-450): cancel when the prediction overlaps, never on the protected branch. */
export const watch = () => {
  if (r1 !== "running" || !pushed) return;
  if (!isProtected && predictedOverlap()) r1 = "cancelled";
};
export const finishR1 = () => { if (r1 !== "running") return; r1 = "passed"; };

/** R2 reaches the check (runSuperseded :386-416, reusedResult :370-378). */
export const decideR2 = () => {
  if (!pushed || r2 !== "none" && r2 !== "waiting") return;
  if (r2 === "waiting") {
    if (r1 === "running") return;
    // waitFor returned: reuse only when the real reads miss the change (:403-410).
    r2 = r1 === "passed" && !realOverlap() ? "reused" : "ran";
    return;
  }
  if (r1 === "passed") { r2 = realOverlap() ? "ran" : "reused"; return; }
  if (r1 === "running") { r2 = predictedOverlap() ? "ran" : "waiting"; return; }
  r2 = "ran";
};

/** Reuse is sound: a result counts for commit 2 only when commit 2 changed nothing it really read. */
export const reuseOnlyWhenInputsUnchanged = () => r2 !== "reused" || !realOverlap();
/** The protected default branch never cancels. */
export const protectedNeverCancels = () => !isProtected || r1 !== "cancelled";
/** Stated claim (memory "Supersede by inputs"): cancel a check only if its traced inputs changed. A known,
 * documented gap: with no trace yet, or a stale prediction, a check is cancelled anyway. check.sh checks
 * that it stays violated, so closing the gap shows up. */
// export const cancelOnlyWhenInputsChanged = () => r1 !== "cancelled" || realOverlap();
