// What a yes is bound to is in ../domain/approvals. Here: what ends a run that would ask for ever, and which lines of a CLI are a question.
import assert from "node:assert/strict";
import test from "node:test";
import * as CI from "@effect-ci/ci";
import * as CIInternal from "@effect-ci/ci/internal";
import { approvalRequestOf, nextApproval } from "./standalone-program.ts";

const shown = { stepId: "deploy", key: "1111111111111111" };

test("a CLI that asks the same again after its yes ends the run, and so does one that never stops asking", () => {
  assert.equal(nextApproval([shown], shown), undefined, "the CLI could not use the decision");
  assert.equal(nextApproval(Array.from({ length: 16 }, (_, n) => ({ stepId: `s${n}`, key: "4444444444444444" })), shown), undefined);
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
