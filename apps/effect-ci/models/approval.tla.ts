// Approval replay. Two paths:
//  local: packages/ci/src/index.ts requestApproval + internal.ts localApprovalReplay: replay iff not forced,
//         every upstream step replayed in this run, and the same request key was approved before.
//  host:  ../src/standalone-program.ts runGoalsHolding: the CLI reports the request (with its key) and
//         exits 4; the host checkpoints, asks (title/summary), restores, and runs `effect-ci run` again with
//         EFFECT_CI_APPROVAL_<STEP>=true bound by EFFECT_CI_APPROVED_REQUEST_<STEP>=<key> (GATE-1 F4).
//         packages/cli/src/approvals.ts boundDecision: another request is not answered; it is reported
//         again, and the host asks again (nextApproval).
// Workflow: `stage` (upstream) produces a request summary s1 or s2; `approve` asks with it.
// `stage` replays (same summary) when its record is cacheable, else it really runs again and may
// produce either summary (a fresh stage ID, as in the oracle's npm example).

type S = "none" | "s1" | "s2";

let cacheable: boolean;
// ── host path
let hostAttempt = 0;
let reruns = 0;
let shown: S = "none";
let approvedStep = false;
let executed: S = "none";
// ── local path (ApprovalReplay)
let localRuns = 0;
let remembered: S = "none"; // the approved request key
let localExecuted: S = "none";
let localAsked: S = "none";
let localReplayedWithoutAsking = false;
let lastUpstreamReplayed = false;

// ── host ─────────────────────────────────────────────────────────────────────
export const hostFirstAttempt = (summary: "s1" | "s2") => {
  if (hostAttempt !== 0) return;
  hostAttempt = 1;
  shown = summary; // the host asks with what the CLI reported
};
export const hostApprove = () => { if (hostAttempt !== 1 || approvedStep) return; approvedStep = true; };
/** Restored from the checkpoint and run again with the step approved for the request shown. */
export const hostSecondAttempt = (rerunSummary: "s1" | "s2") => {
  if (hostAttempt !== 1 || !approvedStep || reruns >= 2) return;
  reruns = reruns + 1;
  const request: S = cacheable ? shown : rerunSummary; // stage replays from the checkpoint's cache, or runs again
  const bound = request === shown;
  if (bound) { hostAttempt = 2; executed = request; return; }
  // Another request: the CLI reports it again, and the host asks again with it.
  shown = request;
  approvedStep = false;
};

// ── local ─────────────────────────────────────────────────────────────────────
export const localRun = (rerunSummary: "s1" | "s2", approve: boolean) => {
  if (localRuns >= 2) return;
  const upstreamReplayed = localRuns > 0 && cacheable;
  const summary: S = upstreamReplayed ? localExecuted : rerunSummary;
  localRuns = localRuns + 1;
  lastUpstreamReplayed = upstreamReplayed;
  if (upstreamReplayed && remembered === summary) { // decide → "replay"
    localReplayedWithoutAsking = true;
    localExecuted = summary;
    return;
  }
  localAsked = summary;
  if (!approve) { localExecuted = summary; return; } // a refusal fails the run and is never remembered
  remembered = summary;
  localExecuted = summary;
};

/** Host: the approval that runs is the request the approver saw. */
export const hostApprovesWhatWasShown = () => hostAttempt !== 2 || executed === shown;
/** Local (the oracle's law): a replay happens only with every upstream replayed and the same request approved. */
export const localReplayOnlyWithReplayedUpstream = () => !localReplayedWithoutAsking || (lastUpstreamReplayed && remembered === localExecuted);
