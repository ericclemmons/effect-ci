import assert from "node:assert/strict";
import test from "node:test";
import { keepalive } from "./git-endpoint.ts";
import { imageProgress, newImage } from "./image-build.ts";
import { imageRun } from "./image-build.test-support.ts";
import { RunSteps } from "./run-steps.ts";
import { runView } from "./run-view.ts";

/** What a push prints while it follows the recorded run, with the second it came. */
const pushed = (t: test.TestContext, options: Parameters<typeof imageRun>[1] & { readonly late?: number } = {}) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout", "Date"], now: 1_000_000 });
  const lines: string[] = [], began = Date.now(), events = imageRun(began, options);
  if (options.late) t.mock.timers.tick(options.late);
  let image: ReturnType<typeof imageProgress>;
  const quiet = keepalive(line => lines.push(`${Math.floor((Date.now() - began) / 1000)} ${line}`), 30_000, () => Date.now(), () => image.still());
  image = imageProgress(quiet.progress);
  for (let at = options.late ?? 0; at <= 175_000; at += 100) {
    while (events[0] && events[0].timestamp <= Date.now()) image.saw(events.shift()!);
    t.mock.timers.tick(100);
  }
  image.stop(); quiet.stop();
  t.mock.timers.reset();
  return lines;
};

test("a push says that it builds the project's new image, how far it is, and for how long", t => {
  assert.deepEqual(pushed(t), [
    "8 Build the new image: starting a machine for it",
    "13 Build the new image: building (machine started in 5 s)",
    "25 Build the new image: pushing (built in 12 s)",
    "42 Build the new image: waiting until Cloudflare can start it (pushed in 17 s)",
    "80 still waiting until Cloudflare can start the new image (39 s)",
    "110 still waiting until Cloudflare can start the new image (1 min 9 s)",
    "129 ✓ Build the new image: ready in 2 min 4 s",
    "160 still running (2m40s)",
  ]);
});

test("a push that follows the run later says only what goes on then, and nothing of an image the host had or finished", t => {
  assert.deepEqual(pushed(t, { late: 60_000 }).slice(0, 2), ["62 Build the new image: waiting until Cloudflare can start it (pushed in 17 s)", "100 still waiting until Cloudflare can start the new image (59 s)"]);
  for (const none of [{ built: false }, { late: 140_000 }]) assert.ok(!pushed(t, none).some(line => /image/.test(line)));
});

test("a build is a step of the run once, with its stages, also when the run slept in it or fails there", () => {
  const steps = (events: ReadonlyArray<object>) => { const seen = new RunSteps(); for (const event of events) seen.saw("run", event); return seen.take().steps; };
  const [build, check] = steps(imageRun(0));
  assert.deepEqual([build!.id, build!.status, build!.start, build!.end, check!.id], [newImage, "ran", 6175, 129900, "test"]);
  assert.deepEqual(build!.image!.stages.map(({ name, start, end }) => [name, start, end]),
    [["start a machine, check out", 6175, 11549], ["build", 11549, 23767], ["push", 23767, 40651], ["wait until Cloudflare can start it", 40651, 129900]]);
  assert.deepEqual(steps(imageRun(0, { built: false })).map(({ id }) => id), ["test"]);
  // Asleep, it starts its open step again.
  const asleep = imageRun(0, { until: 60_000 }), prepare = { type: "step_started", stepName: "image-f34bb05fe64b: prepare-1", timestamp: 70_000 };
  assert.deepEqual(steps([...asleep, prepare]).map(({ status, start, end }) => [status, start, end]), [["running", 6175, undefined]]);
  assert.deepEqual(steps([...asleep, prepare]), steps(asleep));

  const failed = [...imageRun(0, { until: 23_700 }), { type: "workflow_errored", timestamp: 25_000, error: { message: "Building image-f34bb05fe64b from .agents/Dockerfile failed: no such package" } }];
  const view = runView("run", failed, 25_000);
  assert.deepEqual([view.title, view.errors.map(({ message }) => message), view.steps.map(({ id, status, parts }) => [id, status, parts.at(-1)!.name, parts.at(-1)!.failed])],
    ["The new image wasn't built", ["Building image-f34bb05fe64b from .agents/Dockerfile failed: no such package"], [[newImage, "failed", "build", true]]]);
});

test("the run page shows the build as a bar of its own, and counts only the project's checks", () => {
  const view = runView("run", imageRun(0), 170_072);
  assert.deepEqual([view.title, view.lead, view.steps.map(({ id, image }) => [id, image])], ["Passed", { name: "start the run", end: 6175 }, [[newImage, true], ["test", undefined]]]);
  const building = runView("run", imageRun(0, { until: 60_000 }), 65_000);
  assert.deepEqual([building.state, building.steps[0]!.status, building.steps[0]!.parts.at(-1)], ["running", "running", { name: "wait until Cloudflare can start it", start: 40651, end: 65_000 }]);
});
