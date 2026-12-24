// GET /runs/<id>/events ends with its run, also when Cloudflare hands out the run's last event late.
import assert from "node:assert/strict";
import test from "node:test";
import { worker, type WorkerEnvironment } from "./worker.ts";

const step = (eventId: number) => ({ eventId, type: "step_completed", stepName: `step-${eventId}`, timestamp: 1000 + eventId });
/** The stream of a run whose subscription sends `step(1)`, then nothing until `send`. */
const stream = async (status: () => object) => {
  let asked = 0, disposed = 0, send!: (value: object) => void;
  const events = [Promise.resolve(step(1)), new Promise<object>(resolve => { send = resolve; }), new Promise<object>(() => {})];
  const application = worker({ workflow: () => ({ get: async () => ({
    status: async () => { asked++; return status(); },
    subscribe: async () => ({ next: async () => ({ done: false, value: await events.shift() }), [Symbol.dispose]: () => { disposed++; } }),
  }) }) as unknown as Workflow });
  const response = await application.fetch(new Request("https://ci.invalid/runs/run-1/events", { headers: { authorization: "Bearer fixture" } }), { EFFECT_CI_API_TOKEN: "fixture" } as WorkerEnvironment);
  return { response, send, asked: () => asked, disposed: () => disposed };
};

test("a run that is over ends its stream, though its last event hasn't come", async () => {
  const error = { name: "Error", message: "thanks was rejected" }, { response, asked, disposed } = await stream(() => ({ status: "errored", error, output: null }));
  assert.deepEqual((await response.text()).trim().split("\n").map(line => JSON.parse(line)), [step(1), { type: "workflow_errored", instanceId: "run-1", timestamp: 1001, error }]);
  assert.deepEqual([asked(), disposed()], [1, 1]);
});

test("a run that waits is asked once, and its next event still comes", async () => {
  const { response, send, asked } = await stream(() => ({ status: "waiting" }));
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  assert.deepEqual(JSON.parse((await reader.read()).value!), step(1));
  const next = reader.read();
  await new Promise(resolve => setTimeout(resolve, 4500));
  assert.equal(asked(), 1);
  send(step(2));
  assert.deepEqual(JSON.parse((await next).value!), step(2));
  await reader.cancel();
});
