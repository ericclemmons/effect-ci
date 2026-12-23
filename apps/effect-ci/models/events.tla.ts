// Event-driven check commands (#702: packages/cloudflare/src/check-launch.ts, index.ts launchCheck and
// makeRunner's checkEvents path). One command, one run.
//  Workflow: step.do(":id") journals a launch id; step.do(":launch", retries 2) calls the Container's
//            Durable Object launchCheck; then step.waitForEvent(check-<id>, timeout).
//  Object:   launchCheck stores check-launch:<id> under blockConcurrencyWhile (a launch seen again never
//            runs again), runs the command after it returns, stores it finished, then sends the outcome
//            (notifyRun, retried with backoff).
//  A launch first runs the check's install, in the same Container, and starts the command only once it
//  passed. A restart of the Object meanwhile loses the launch: it surely never started its command, so
//  the run launches it again, install and all, even one that must never run twice.
// Faults: a launch RPC lost before or after the Object took it (the step retries), a transient
// sendEvent failure, a duplicate event, the Object's restart (a deploy): its in-memory work is gone,
// while its Container (scheduling policy durable_object) runs on, and the Container stopping.
// Model assumptions: sendEvent failures are transient (fewer than notifyRun's 5 tries); an event sent
// before the Workflow waits is kept for it (Workflows buffer events per instance).
// The waitForEvent timeout always can end a run; the invariants say a run never needs it.
// #796: a platform fault (the Container gone) loses a launch, never the check: the Workflow launches
// it again in a fresh Container (a new journaled launch id), up to platformAttempts times. Faults stay
// under that budget: a fault on every attempt is no blip (a Container out of memory).

type Wf = "launching" | "waiting" | "got" | "failed";
type Record = "none" | "started" | "finished" | "notified";

/** The fix: a new incarnation of the Object reports the launches the old one took and never reported. */
const recover = true;
/** The fix (7f23b8e): a new incarnation reattaches to a command its Container still runs, by the
 * result the command captures (captured-command.ts), and reports that, not "no result". */
const reattach = true;

/** The fix (#796): a run that took a lost outcome launches the command again, in a fresh Container. */
const relaunch = true;
const platformAttempts = 3;

let wf: Wf = "launching";
let attempts = 1;
let faults = 0; // platform faults so far, across attempts (Containers gone, or the Object before the command started)
let totalExecutions = 0;
let tries = 0;
let record: Record = "none";
let installing = false; // the install before the command, in the Container
let running = false; // the command, running in the Container
let watching = false; // the Object waits on the command (its waitUntil)
let captured = false; // the command's result, in its capture directory in the Container
let containerGone = false;
let notifying = false; // the Object's in-memory notifyRun loop
let lostResult = false; // the outcome the Object sends is "no result" (the command was lost)
let executions = 0;
let failures = 0;
let buffered = 0; // events sent to the instance, not yet taken
let taken = 0;
let takenLost = false;
let restarts = 0;
let duplicates = 0;

/** step.do(":launch"): the RPC is lost before the Object, or its acknowledgement is lost after. */
export const launch = (lost: "none" | "before" | "after") => {
  if (wf !== "launching" || tries >= 3) return;
  tries = tries + 1;
  if (lost !== "before" && record === "none") { record = "started"; installing = true; watching = true; }
  if (lost === "none") wf = "waiting";
  else if (tries === 3) wf = "failed"; // the step's retries ran out: the run fails, no wait
};
/** The install passed: the Object that waited for it starts the command. After a restart nobody does. */
export const installed = () => {
  if (!installing) return;
  installing = false;
  if (watching) running = true;
};
export const runCommand = () => {
  if (!running) return;
  running = false;
  executions = executions + 1;
  totalExecutions = totalExecutions + 1;
  captured = true;
  if (!watching) return;
  watching = false;
  record = "finished";
  lostResult = false;
  notifying = true;
};
/** The Container stops (a crash, an interrupt): the command and its capture are gone. */
export const stopContainer = () => {
  if (containerGone || faults >= platformAttempts - 1) return;
  faults = faults + 1;
  containerGone = true;
  installing = false;
  running = false;
  captured = false;
  if (!watching) return;
  watching = false;
  record = "finished";
  lostResult = true;
  notifying = true;
};
export const notify = (ok: boolean) => {
  if (!notifying) return;
  if (ok) { notifying = false; record = "notified"; buffered = buffered + 1; return; }
  if (failures < 2) failures = failures + 1;
};
/** A duplicate delivery of the same event (an at-least-once retry that did land). */
export const duplicate = () => {
  if (record !== "notified" || duplicates >= 1) return;
  duplicates = duplicates + 1;
  buffered = buffered + 1;
};
/** step.waitForEvent takes one event of its type. */
export const take = () => {
  if (wf !== "waiting" || buffered === 0) return;
  buffered = buffered - 1;
  taken = taken + 1;
  takenLost = lostResult;
  wf = "got";
};
/** The Object restarts (a deploy): its wait on the command and its notifyRun loop are gone. */
export const restart = () => {
  if (restarts >= 1) return;
  // It loses a launch whose command hasn't started, so it is a fault like a Container that stops.
  if (installing && watching) {
    if (faults >= platformAttempts - 1) return;
    faults = faults + 1;
  }
  restarts = restarts + 1;
  watching = false;
  notifying = false;
  if (!recover) return;
  // The new incarnation: a launch whose command never started is lost; its Container goes with the next
  // launch, and with it what is left of the install. A launch started and never finished is awaited again while its Container
  // runs (its result read from the capture), lost once the Container is gone; one finished and
  // never reported is reported again.
  if (record === "started" && reattach && !containerGone && (running || captured)) {
    if (captured) { record = "finished"; lostResult = false; notifying = true; } else watching = true;
  } else if (record === "started") { record = "finished"; lostResult = true; notifying = true; }
  else if (record === "finished") notifying = true;
};

/** The Workflow, after a lost outcome: a new launch (journaled id) in a fresh Container. The old
 * launch's record and Container are done with; nothing of them reaches the new launch's event. */
export const relaunchCheck = () => {
  if (!relaunch || wf !== "got" || !takenLost || attempts >= platformAttempts) return;
  attempts = attempts + 1;
  wf = "launching"; tries = 0; record = "none"; installing = false; running = false; watching = false; captured = false;
  containerGone = false; notifying = false; lostResult = false; executions = 0; buffered = 0;
  taken = 0; takenLost = false; duplicates = 0;
};

/** Exactly once: a launch's command runs at most once, however often the launch step retries. */
export const commandRunsAtMostOnce = () => executions <= 1;
/** The run takes one outcome, and a result it takes is the command's own. */
export const oneOutcome = () => taken <= 1 && (taken === 0 || takenLost || executions === 1);
/** No lost launch: a waiting run always has something on its way (the command, its outcome, or an
 * event kept for it). Otherwise only the step's timeout (an hour by default) ends it. */
export const waitingRunIsAwaited = () => wf !== "waiting" || ((installing || running) && watching) || notifying || buffered > 0;
/** A command that started is lost only with its Container: a deploy alone never loses it. */
export const lostOnlyWithTheContainer = () => !(taken > 0 && takenLost) || containerGone || executions === 0 && !running;
/** A platform fault never decides a check: a run that ends with an outcome took the command's own
 * result, as a fault-free run would (faults stay under the attempt budget). */
export const faultFree = () => !(wf === "got" && takenLost && !(relaunch && attempts < platformAttempts));
/** Each attempt runs the command at most once: a retry runs it again only after a fault lost it. */
export const runsOncePerFault = () => totalExecutions <= faults + 1;
