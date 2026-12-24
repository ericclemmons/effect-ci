// F4 (GATE-1): a host approval answers the request the approver saw. The host checkpoints, asks,
// then reruns `effect-ci run` with the step approved; a step whose upstream really ran again may
// ask something else on that rerun. The decision is bound to the request's key, and a different
// request is asked again. The CLI half is in packages/cli/src/approvals.test.ts.
import assert from "node:assert/strict";
import test from "node:test";
import * as CI from "@effect-ci/ci";
import * as CIInternal from "@effect-ci/ci/internal";
import { approvalRequestOf, approvalVariables, nextApproval } from "./standalone-program.ts";

const shown = { stepId: "deploy", key: "1111111111111111" };

test("F4: the rerun's approval is bound to the request the approver saw", () => {
  assert.deepEqual(approvalVariables([shown]),
    ["EFFECT_CI_APPROVAL_DEPLOY=true", "EFFECT_CI_APPROVED_REQUEST_DEPLOY=1111111111111111"]);
});

test("F4: the same step asking a different request on the rerun is asked again; the same request again ends the run", () => {
  assert.deepEqual(nextApproval([], shown), [shown]);
  const changed = { stepId: "deploy", key: "2222222222222222" };
  assert.deepEqual(nextApproval([shown], changed), [changed], "the approver never saw this one: ask");
  assert.equal(nextApproval([shown], shown), undefined, "the CLI could not use the decision: fail, don't loop");
  assert.deepEqual(nextApproval([shown], { stepId: "release", key: "3333333333333333" }), [shown, { stepId: "release", key: "3333333333333333" }]);
  assert.equal(nextApproval(Array.from({ length: 16 }, (_, n) => ({ stepId: `s${n}`, key: "4444444444444444" })), changed), undefined, "bounded");
});

// No compatibility path (a prototype, no older CLIs): a request without its key, or a CLI's bare
// "no approval handler" error, is never asked, so no decision reaches a step unbound to a request.
test("F4: only a request with its key is asked; an unbound request or bare error fails the run", () => {
  const failure = (stderr: string) => new CI.CommandError("run", "effect-ci run", "/workspace", 4, undefined, { stdout: "", stderr, truncated: false });
  const line = (value: object) => `${CIInternal.approvalRequestMarker}${JSON.stringify(value)}`;
  assert.equal(approvalRequestOf(failure(line({ stepId: "deploy", title: "Deploy?", summary: "s" }))), undefined, "no key");
  assert.equal(approvalRequestOf(failure("[CI_APPROVAL_UNAVAILABLE]: No approval handler is available for deploy")), undefined, "bare error");
  assert.deepEqual(approvalRequestOf(failure(line({ stepId: "deploy", title: "Deploy?", summary: "s", key: shown.key }))),
    { stepId: "deploy", title: "Deploy?", summary: "s", key: shown.key });
  assert.equal(approvalRequestOf(failure(line({ stepId: "deploy", title: "Deploy?", key: shown.key, slack: "#deploys" })))?.slack, "#deploys");
});
