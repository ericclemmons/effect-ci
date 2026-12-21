// Branch-scoped receipt reuse (../src/check-receipts.ts), with the real `reuseNamespacesOf`
// imported from the source. Every run's container may forge what it reports
// (check-receipts.ts:9-13), so the model lets any run write a forged receipt into its own namespace.
// Commits: X (pushed on branch f) and Y (pushed on branch g). Either may go through the queue and land.
import { reuseNamespacesOf } from "../src/check-receipts.ts";

type Commit = "X" | "Y";
type Run = "featureX" | "featureY" | "queueX" | "queueY" | "mainX" | "mainY" | "tagX";

const main = "refs/heads/main";
const params = (run: Run) =>
  run === "featureX" ? { trigger: "remote", ref: "refs/heads/f", revision: "X" }
  : run === "featureY" ? { trigger: "remote", ref: "refs/heads/g", revision: "Y" }
  : run === "queueX" ? { trigger: "remote", ref: "refs/effect-ci/queue/main/X", revision: "X", queue: { base: "main" } }
  : run === "queueY" ? { trigger: "remote", ref: "refs/effect-ci/queue/main/Y", revision: "Y", queue: { base: "main" } }
  : run === "mainX" ? { trigger: "remote", ref: main, revision: "X" }
  : run === "mainY" ? { trigger: "remote", ref: main, revision: "Y" }
  : { trigger: "remote", ref: "refs/tags/v1", revision: "X" };
/** artifacts-push.ts landedRun: a main run of a commit the host landed. */
const landedRun = (run: Run) => (run === "mainX" && landed.X) || (run === "mainY" && landed.Y);
const commitOf = (run: Run): Commit => (run === "featureY" || run === "queueY" || run === "mainY" ? "Y" : "X");

/** Forged receipts by namespace: which commit's code wrote them. */
let forged: { ns: string; by: Commit }[] = [];
let landed: { X: boolean; Y: boolean } = { X: false, Y: false };
/** Runs with ref = main: startLandedRun for a landed commit, and (uncheckedMainRun) any other, such as
 * POST /runs or an older host's raw-push fall-through. Only `landed` decides the namespace. */
let started: { mainX: boolean; mainY: boolean } = { mainX: false, mainY: false };
/** Whether a run trusted a forged receipt written by another commit's code that never landed. */
let fooled = false;

const has = (ns: string, by: Commit) => forged.some(r => r.ns === ns && r.by === by);

/** A run's container reports a forged pass: the host signs it into the run's `own` namespace. */
export const forge = (run: Run) => {
  if ((run === "mainX" && !started.mainX) || (run === "mainY" && !started.mainY)) return;
  const own = reuseNamespacesOf(params(run), main, landedRun(run)).own;
  if (own === undefined || has(own, commitOf(run))) return;
  forged.push({ ns: own, by: commitOf(run) });
};

/** A run reads what its namespaces hold (trustedEvidence). */
export const read = (run: Run) => {
  if ((run === "mainX" && !started.mainX) || (run === "mainY" && !started.mainY)) return;
  const reads = reuseNamespacesOf(params(run), main, landedRun(run)).reads;
  const bad = forged.some(r => reads.includes(r.ns) && r.by !== commitOf(run) && !landed[r.by]);
  if (bad && !fooled) fooled = true;
};

/** The queue lands a commit; then the host starts main's own run of it, which promotes queue:<rev>. */
export const land = (c: Commit) => {
  if (landed[c]) return;
  landed[c] = true;
  const run: Run = c === "X" ? "mainX" : "mainY";
  if (c === "X") started.mainX = true; else started.mainY = true;
  const p = reuseNamespacesOf(params(run), main, landedRun(run));
  if (p.promote && p.own)
    for (const by of ["X", "Y"] as const) if (has(p.promote, by) && !has(p.own, by)) forged.push({ ns: p.own, by });
};

/** "A branch can fool only itself": no run trusts forged evidence written by code that never landed. */
export const branchFoolsOnlyItself = () => !fooled;
/** "The default branch's namespace holds only what landed there." */
export const mainHoldsOnlyLanded = () => forged.every(r => r.ns !== main || landed[r.by]);
/** A queue candidate never writes into another commit's namespace. */
export const queueKeptApart = () => forged.every(r => !r.ns.startsWith("queue:") || r.ns === `queue:${r.by}`);

/** A refs/heads/main run of a commit that never landed (POST /runs; the F1 fall-through before GATE-1). */
export const uncheckedMainRun = (c: Commit) => {
  if (c === "X") started.mainX = true; else started.mainY = true;
};
