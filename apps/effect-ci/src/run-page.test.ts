import assert from "node:assert/strict";
import { realpath } from "node:fs/promises";
import { createRequire } from "node:module";
import test from "node:test";
import { checksRoute } from "./commit-checks.ts";
import { passedElsewhere, runView, type RunEvent } from "./run-view.ts";

const commit = "0ef2dfdb845cd1a2b3c4d5e6f708192a3b4c5d6e", started = 1_798_000_000_000;
/** A run as its events say it: `lint` failed with `output`, `build` was reused. */
const failedRun = (lint: string, branch: string, output: ReadonlyArray<string>): ReadonlyArray<RunEvent> => [
  { type: "workflow_queued" },
  { type: "workflow_started", params: { repository: "https://artifacts.invalid/git/ns/app.git", ref: `refs/heads/${branch}`, revision: commit } },
  { type: "step_started", stepName: `slot:${JSON.stringify(lint)}-1` },
  { type: "step_completed", stepName: `slot:${JSON.stringify(lint)}-1`, output: true },
  { type: "step_completed", stepName: 'check:"build"-1', output: { check: "build", result: "reused", commit: "54d58de0650b6", why: "inputs unchanged" } },
  { type: "step_completed", stepName: `check:${JSON.stringify(lint)}-1`, output: { check: lint, result: "failed", failure: { target: "lint", exitCode: 1, lines: output } } },
  { type: "workflow_errored", error: { message: "Command failed (1): node /opt/effect-ci/hosted.mjs --format=text\nlint failed" } },
].map((event, index) => ({ ...event, eventId: index + 1, timestamp: started + index * 1000 }));

const typeError = ["▸ lint  $ pnpm lint", "src/port.ts(1,14): error TS2322: Type 'string' is not assignable to type 'number'.", "[ELIFECYCLE] Command failed with exit code 1."];

test("a failed run's page says what failed, where and why, and what it reused", () => {
  const view = runView("run-1", failedRun("lint", "retitle", typeError), started + 60_000);
  assert.deepEqual([view.state, view.title, view.repo, view.branch, view.commit], ["failed", "lint failed", "app", "retitle", commit]);
  assert.deepEqual(view.errors, [{ steps: ["lint"], where: "src/port.ts:1:14", message: "TS2322: Type 'string' is not assignable to type 'number'." }], "neither the host's command nor JSON");
  assert.deepEqual(view.lead, { name: "start the run", end: started + 2000 }, "until its first step");
  const { build, lint } = Object.fromEntries(view.steps.map(step => [step.id, step]));
  assert.deepEqual([build?.status, build?.why, build?.commit], ["reused", "nothing it read changed since", "54d58de0650b6"]);
  assert.deepEqual([lint?.status, lint?.output?.[0], lint?.command], ["failed", "$ pnpm lint", "ci run lint"]);
});

test("the page never says more than the run's events: a pass in the queue may not land, a failed run may still go on, a failed node is no pass", () => {
  const events = failedRun("lint", "main", typeError), at = started + 60_000;
  const going = runView("run-1", events.slice(0, -1), at);
  assert.deepEqual([going.state, going.live, runView("run-1", events, at).live], ["failed", true, false]);
  const ended = (nodes: ReadonlyArray<object>) => runView("run-1", [...events.slice(0, 2), { type: "workflow_completed", timestamp: at, output: { nodes } }], at);
  assert.deepEqual([ended([{ id: "lint", status: "errored" }]).title, ended([{ id: "lint", status: "errored", optional: true }]).title], ["lint failed", "Passed"]);
});

test("main's own run names the checks that passed in another run, and only those", () => {
  const checks = { run: "artifacts-queue-app-1", status: "passed", checks: [{ name: "project workflow", status: "passed" }, { name: "lint", status: "passed" }, { name: "build", status: "passed" }, { name: "e2e", status: "skipped" }, { name: "deploy", status: "passed" }] } as const;
  const steps = runView("run-1", failedRun("deploy", "main", []), started).steps.filter(step => step.id === "deploy"), id = "artifacts-landed-app-1";
  assert.deepEqual(passedElsewhere(id, { steps }, checks), { run: "artifacts-queue-app-1", names: "lint and build" });
  assert.deepEqual([passedElsewhere(id, { steps }, { ...checks, status: "failed" }), passedElsewhere(id, { steps }, { ...checks, run: id }), passedElsewhere("artifacts-queue-app-1", { steps }, checks), passedElsewhere(id, { steps }, undefined)], [undefined, undefined, undefined, undefined]);
});

test("the run page shows what a repository wrote as text, never as markup", async () => {
  const require = createRequire(import.meta.url), plugin = await realpath(new URL("../node_modules/@cloudflare/vite-plugin", import.meta.url));
  const { build } = require(require.resolve("esbuild", { paths: [plugin] }));
  const bundle = await build({ stdin: { resolveDir: new URL("../repo-browser/src", import.meta.url).pathname, loader: "tsx", contents: `
      import { renderToStaticMarkup } from "react-dom/server.browser";
      import { Run } from "./run-page";
      export const render = props => renderToStaticMarkup(<Run {...props} />);` },
    bundle: true, write: false, format: "esm", platform: "browser", jsx: "automatic", define: { "process.env.NODE_ENV": '"production"' }, logLevel: "error" });
  // React's renderer opens a channel it never closes, which would keep this process alive.
  Object.assign(globalThis, { MessageChannel: class { port1 = {}; port2 = {}; }, window: globalThis, location: new URL("https://host.invalid/runs/run-1"),
    document: { querySelector: () => ({ content: "https://dash.cloudflare.com/x/{id}" }) } });
  const { render } = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`) as { render: (props: object) => string };
  const markup = '<img src=x onerror="alert(1)">';
  const html = render({ id: '"><script>', namespace: "ns", ahead: 0, events: failedRun(`lint ${markup}`, `x-${markup}`, [`▸ lint  $ pnpm lint ${markup}`, `src/a.ts(1,2): error TS1: ${markup}`, `more ${markup}`]) });
  assert.doesNotMatch(html, /<(img|script)/i);
  // Its name, its branch, its error and its output are all there.
  assert.ok(html.split("&lt;img src=x").length > 6, html);
});

test("a repository whose only runs are on a branch has its newest one in the list, for one status each", async () => {
  const asked: string[] = [];
  const workflow = { get: async (id: string) => ({ status: async () => { asked.push(id); if (id === "gone") throw new Error("instance.not_found"); return { status: "errored", error: { message: "lint failed" } }; } }) } as unknown as Workflow;
  const route = (query: string) => checksRoute(new Request(`https://host.invalid/api/checks?${query}`), () => workflow, () => { throw new Error("reads no commits"); },
    async repos => { assert.deepEqual(repos, ["app", "old", "new"]); return { app: { run: "artifacts-app-1", at: 5 }, old: { run: "gone", at: 1 } }; }, async () => ["main"]);
  assert.deepEqual(await (await route("repos=app,old,new")).json(), { repos: { app: { run: "artifacts-app-1", at: 5, status: "failed" } } });
  assert.deepEqual(asked, ["artifacts-app-1", "gone"]);
  assert.equal((await route("repos=app,../x")).status, 400);
});
