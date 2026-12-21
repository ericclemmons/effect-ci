// Push-driven supersession (#704: packages/cloudflare/src/branch-coordinator.ts, branch-supersede.ts
// waitFor / subscription, index.ts launchCheck's subscribe, github-cloudflare's "supersede:end").
// Run R1's check is attempt A, running in Container C1. Run R2's same check, in Container C2, waits
// for A: it subscribes (the coordinator adds C2 to its watchers), reads A, and waits for A's event,
// with no poll and no timeout of its own. The coordinator sends each finished attempt to its watchers
// (#notify); "supersede:end" marks R1's attempts still running failed, abandoned, once R1 ends.
// Faults: a transient branchEvent failure, C1's Object restarting (its command is gone), and an
// operator terminating R1 (no "supersede:end").
// Model assumption: a delivery fails fewer times than it is retried (5).

/** The fix: a failed delivery is retried and the watcher kept; only a watcher that says it no longer
 * listens is dropped. Before: any failure dropped the event and the watcher, for good. */
const retryDelivery = true;
/** The fix (events.tla.ts): a new incarnation of C1's Object reports its lost launch, so R1 fails now.
 * Before: R1 waited for its step's timeout (an hour), and A stayed running all that time. */
const recover = true;
/** R2 subscribes before it reads A, so A's finish lands either in the read or in an event. */
const subscribeFirst = true;
/** An operator terminates R1 (the host never does). A documented gap: see noOrphanedAttempt. */
const terminate = false;

let a: "running" | "passed" | "failed" = "running";
let c1: "running" | "lost" | "done" = "running";
let r1: "waiting" | "failing" | "ended" | "terminated" = "waiting";
let w: "idle" | "read" | "subscribed" | "waiting" | "done" = "idle";
let readRunning = false; // what R2's read of A saw
let watching = false; // C2 is among the coordinator's watchers
let listening = false; // C2 has a listener (branchListeners)
let inflight = false; // A's event on its way to C2
let failures = 0;

/** The coordinator's #notify for A's finish: one delivery per watcher it has now. */
const emit = () => { if (watching) inflight = true; };
const close = () => { listening = false; watching = false; };

export const subscribe = () => {
  if (subscribeFirst ? w !== "idle" : w !== "read") return;
  listening = true; watching = true;
  if (subscribeFirst) { w = "subscribed"; return; }
  if (!readRunning) { w = "done"; close(); return; }
  w = "waiting";
};
export const read = () => {
  if (subscribeFirst ? w !== "subscribed" : w !== "idle") return;
  readRunning = a === "running";
  if (!subscribeFirst) { w = "read"; return; }
  if (!readRunning) { w = "done"; close(); return; }
  w = "waiting";
};
/** C1 finishes A: runSuperseded updates the coordinator, then C1 reports to R1, which ends. */
export const finish = () => {
  if (c1 !== "running") return;
  c1 = "done"; a = "passed"; emit();
  if (r1 === "waiting") r1 = "ended";
};
/** C1's Object restarts: A's command is gone, and R1 gets the lost launch as its outcome. */
export const restartC1 = () => {
  if (c1 !== "running") return;
  c1 = "lost";
  if (recover && r1 === "waiting") r1 = "failing";
};
/** R1 ends after its failure: "supersede:end" abandons A. */
export const endR1 = () => {
  if (r1 !== "failing") return;
  r1 = "ended";
  if (a === "running") { a = "failed"; emit(); }
};
export const terminateR1 = () => {
  if (!terminate || (r1 !== "waiting" && r1 !== "failing")) return;
  r1 = "terminated";
};
export const deliver = (ok: boolean) => {
  if (!inflight) return;
  if (ok) {
    inflight = false;
    if (!listening) { watching = false; return; } // "not listening": the coordinator drops C2
    if (w === "waiting") { w = "done"; close(); }
    return;
  }
  if (!retryDelivery) { inflight = false; watching = false; return; }
  if (failures < 2) failures = failures + 1;
};

/** No deaf waiter: R2 waiting for A always hears A's finish (A is still running and C2 is watched,
 * or A's event is on its way). Otherwise only R2's own step timeout ends the wait. */
export const waiterHearsTheFinish = () => w !== "waiting" || (watching && (a === "running" || inflight));
/** No orphaned attempt: A stays running only while C1 runs it or R1 is about to end and abandon it. */
export const noOrphanedAttempt = () => a !== "running" || c1 === "running" || r1 === "failing";
