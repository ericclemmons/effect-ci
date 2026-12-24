// GET /runs/<id>/events ends with its run, also when Cloudflare hands out the run's last event late.
import assert from "node:assert/strict";
import test from "node:test";
import { worker, type WorkerEnvironment } from "./worker.ts";

const step = (eventId: number) => ({ eventId, type: "step_completed", stepName: `step-${eventId}`, timestamp: 1000 + eventId });
/** The stream of a run whose subscription sends `step(1)`, then nothing until `send`. */
const stream = async (status: () => object, cursor?: number, first: ReadonlyArray<object> = [step(1)]) => {
  let asked = 0, disposed = 0, send!: (value: object) => void;
  const events = [...cursor === undefined ? first.map(event => Promise.resolve(event)) : [], new Promise<object>(resolve => { send = resolve; }), new Promise<object>(() => {})];
  const application = worker({ workflow: () => ({ get: async () => ({
    status: async () => { asked++; return status(); },
    subscribe: async () => ({ next: async () => ({ done: false, value: await events.shift() }), [Symbol.dispose]: () => { disposed++; } }),
  }) }) as unknown as Workflow });
  const response = await application.fetch(new Request(`https://ci.invalid/runs/run-1/events${cursor === undefined ? "" : `?cursor=${cursor}`}`, { headers: { authorization: "Bearer fixture" } }), { EFFECT_CI_API_TOKEN: "fixture" } as WorkerEnvironment);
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

test("a stream that has sent nothing makes up no end: it doesn't know when the run ended", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { response, asked } = await stream(() => ({ status: "complete" }), 9);
  const reader = response.body!.getReader();
  const read = reader.read();
  // What the stream does between its timers runs before each `setImmediate`.
  for (let minute = 0; minute < 5; minute++) { await new Promise(resolve => setImmediate(resolve)); t.mock.timers.tick(60_000); }
  assert.equal(await Promise.race([read, new Promise(resolve => setImmediate(resolve, "silent"))]), "silent");
  assert.equal(asked(), 0);
  await reader.cancel();
});

test("a step that ended just before the run still comes before the end", async () => {
  const { response, send, asked } = await stream(() => { setTimeout(() => send(step(2)), 100); return { status: "complete", output: 1 }; });
  assert.deepEqual((await response.text()).trim().split("\n").map(line => JSON.parse(line)), [step(1), step(2), { type: "workflow_completed", instanceId: "run-1", timestamp: 1002, output: 1 }]);
  assert.equal(asked(), 1);
});

test("a run's own end closes its stream at once, with no second end", async () => {
  const { response, send, asked, disposed } = await stream(() => ({ status: "complete" })), end = { ...step(2), type: "workflow_completed" };
  send(end);
  assert.deepEqual((await response.text()).trim().split("\n").map(line => JSON.parse(line)), [step(1), end]);
  assert.deepEqual([asked(), disposed()], [0, 1]);
});

test("a run's last step ends its stream sooner; one before its checks run in the project's own image doesn't", async () => {
  const end = { ...step(1), stepName: "supersede:end-1" }, inImage = { ...step(2), type: "step_started", stepName: "image-69df:check-1" }, late = { ...step(3), stepName: "image-69df:check-1" };
  const last = { type: "workflow_errored", instanceId: "run-1" }, lines = async (response: Response) => (await response.text()).trim().split("\n").map(line => JSON.parse(line));
  for (const only of [end, { ...end, stepName: "image-69df:supersede:end-1" }]) {
    const began = Date.now(), { response, asked } = await stream(() => ({ status: "errored" }), undefined, [only]);
    assert.deepEqual(await lines(response), [only, { ...last, timestamp: 1001 }]);
    assert.ok(Date.now() - began < 1000);
    assert.equal(asked(), 1);
  }
  // The failed check's line comes 0.7 s after the run's end.
  const { response, send, asked } = await stream(() => { setTimeout(() => send(late), 700); return { status: "errored" }; }, undefined, [end, inImage]);
  assert.deepEqual(await lines(response), [end, inImage, late, { ...last, timestamp: 1003 }]);
  assert.equal(asked(), 1);
});
