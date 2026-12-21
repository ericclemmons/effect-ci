import assert from "node:assert/strict";
import test from "node:test";
import { runningSteps } from "./running-steps.ts";

const event = (type: string, name: string, timestamp?: number) => ({ type, stepName: name, ...(timestamp === undefined ? {} : { timestamp }) });

test("what is running is named with its usual time, until its result", () => {
  let now = 100_000;
  const steps = runningSteps(() => now), said: string[] = [];
  const usual = { '["test 4 of 6",3]': 12_000 };
  const seen = (...args: Parameters<typeof event>) => steps.seen("run", event(...args), usual, line => said.push(line));
  assert.equal(steps.describe(), "");
  seen("step_started", 'command:["test 4 of 6",3]:id-1', now);
  seen("step_started", 'command:["test 4 of 6",3]:launch-1', now);
  seen("step_started", 'command:["lint",1]:launch-1', now + 1000);
  seen("wait_started", 'command:["test 4 of 6",3]:result-1');
  now += 15_000;
  assert.equal(steps.describe(), "test 4 of 6 15 s (usually 12 s), lint 14 s");
  seen("wait_completed", 'command:["test 4 of 6",3]:result-1');
  assert.equal(steps.describe(), "lint 14 s");
  // Launched again after a platform fault.
  seen("step_started", 'command:["test 4 of 6",3]#2:launch-1', now);
  assert.equal(steps.describe(), "lint 14 s, test 4 of 6 0 s (usually 12 s)");
  steps.end("run");
  assert.equal(steps.describe(), "");
  assert.deepEqual(said, []);
});

test("a step slower than usual gets one line, and one that finished gets none", async () => {
  const steps = runningSteps(), said: string[] = [];
  const usual = { '["test 4 of 6",1]': 12_000, '["lint",1]': 12_000 };
  // Launched 22 s ago, as a push that starts following late sees it.
  for (const step of ["test 4 of 6", "lint"]) steps.seen("run", event("step_started", `command:["${step}",1]:launch-1`, Date.now() - 21_950), usual, line => said.push(line));
  steps.seen("run", event("wait_completed", 'command:["lint",1]:result-1'), usual, line => said.push(line));
  await new Promise(resolve => setTimeout(resolve, 700));
  assert.deepEqual(said, ["test 4 of 6: 22 s, usually 12 s; still running"]);
  steps.end("run");
});
