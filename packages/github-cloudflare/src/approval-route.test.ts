// The approval route answers a run's waiting request. An answer that comes too late (the run
// already ended: approved elsewhere, rejected or expired) gets a 409 that says why.
import assert from "node:assert/strict";
import test from "node:test";
import { worker, type WorkerEnvironment } from "./worker.ts";

const environment = { EFFECT_CI_API_TOKEN: "fixture" } as WorkerEnvironment;
const answer = (status: string, sendEvent: () => Promise<void> = async () => {}) => {
  const sent: unknown[] = [];
  const application = worker({ workflow: () => ({
    get: async () => ({ status: async () => ({ status }), sendEvent: async (event: unknown) => { sent.push(event); await sendEvent(); } }),
  }) as unknown as Workflow });
  const response = application.fetch(new Request("https://ci.invalid/runs/run-1/approvals/deploy-request", {
    method: "POST", body: JSON.stringify({ decision: "approved" }),
    headers: { authorization: "Bearer fixture", origin: "https://ci.invalid", "content-type": "application/json" },
  }), environment);
  return { response, sent };
};

test("an answer to a waiting run resumes it", async () => {
  const { response, sent } = answer("waiting");
  assert.equal((await response).status, 200);
  assert.equal(sent.length, 1);
});

test("an answer after the run ended is a 409 that says the run already ended, and sends nothing", async () => {
  for (const status of ["complete", "errored", "terminated"]) {
    const { response, sent } = answer(status);
    const late = await response;
    assert.equal(late.status, 409, status);
    assert.match(await late.text(), new RegExp(`already ended \\(${status}\\)`));
    assert.equal(sent.length, 0);
  }
});

test("a run that could not take the answer is a 503 with the reason, not an empty 500", async () => {
  const { response } = answer("running", async () => { throw new Error("workflows unavailable"); });
  const failed = await response;
  assert.equal(failed.status, 503);
  assert.match(await failed.text(), /Could not record the decision: Error: workflows unavailable/);
});

test("an answer for a run that doesn't exist is a 404", async () => {
  const application = worker({ workflow: () => ({ get: async () => { throw new Error("instance.not_found"); } }) as unknown as Workflow });
  const response = await application.fetch(new Request("https://ci.invalid/runs/gone/approvals/deploy-request", {
    method: "POST", body: JSON.stringify({ decision: "approved" }),
    headers: { authorization: "Bearer fixture", origin: "https://ci.invalid", "content-type": "application/json" },
  }), environment);
  assert.equal(response.status, 404);
});
