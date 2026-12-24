// `ci push`'s own Git against the host's Git endpoint: what `ci profile` says of the push, and what it never holds.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { renderTimeline, timelineOf } from "../../../packages/cli/src/profile.ts";
import { answeredLines } from "./artifacts-push.ts";
import { checkEndLines } from "./git-endpoint.ts";
import { setup } from "./git-host.test-support.ts";

// Not checked with the Worker's types.
const { gitPush } = await import(new URL("../../../packages/cli/src/push.ts", import.meta.url).href);

// Its own temp folder: another push on this machine makes such folders too.
const own = mkdtempSync(join(tmpdir(), "effect-ci-push-times-test-"));
process.env.TMPDIR = own;
process.on("exit", () => rmSync(own, { recursive: true, force: true }));

test("a push says where its time went on both sides of the moment its code is stored, without a token, an address or a line of its own", { timeout: 60_000 }, async t => {
  const { work, remote, commit, close } = await setup({ calls: true, holdMs: 300, signIn: "s3cret-token" });
  t.after(close);
  // A helper that takes its time, as `ci git-credential` does.
  writeFileSync(join(work, "../git-credential"), "#!/bin/sh\nsleep 0.3; echo username=ci; echo password=s3cret-token\n", { mode: 0o755 });
  const env = { ...process.env, GIT_CONFIG_COUNT: "2", GIT_CONFIG_KEY_0: "credential.helper", GIT_CONFIG_VALUE_0: "", GIT_CONFIG_KEY_1: "credential.helper", GIT_CONFIG_VALUE_1: `!sh '${join(work, "../git-credential")}'` };
  const target = { remote, repo: "app" };
  commit("first");
  assert.equal((await gitPush(work, target, ["HEAD:refs/heads/main"], env, false)).status, 0);
  commit("second");
  const { status, lines, times } = await gitPush(work, target, ["HEAD:refs/heads/main"], env, false);
  assert.equal(status, 0, lines.join("\n"));
  assert.ok(times, "the host said what it did");
  assert.ok(!lines.some((line: string) => line.startsWith("calls")), lines.join("\n"));
  const said = JSON.stringify(times);
  assert.ok(!said.includes("s3cret") && !said.includes("127.0.0.1") && !said.includes("Basic") && !said.includes(work), said);
  const timeline = timelineOf([], times, 0);
  const push = timeline.push!, names = push.rows.map(row => row.name);
  for (const name of ["git push: start", "GET info/refs → 401", "credential helper: ci git-credential get", "fetch info/refs", "git pack-objects", "fetch git-receive-pack"])
    assert.ok(names.includes(name), `${name} in ${names.join(", ")}`);
  const helper = push.rows.find(row => row.name.startsWith("credential helper"))!, store = push.rows.find(row => row.name === "fetch git-receive-pack")!;
  assert.ok(helper.endMs - helper.startMs >= 300 && store.endMs - store.startMs >= 300, "each has its own time");
  assert.match(renderTimeline(timeline), /^PUSH total: \d+\.\d\d s, not covered: \d\.\d\d s$/m);
  assert.ok(push.rows.every(row => row.endMs <= 0) && timeline.rows.every(row => row.startMs >= 0), "zero is the moment the code is stored");
});

const folders = () => readdirSync(tmpdir()).filter(name => name.startsWith("effect-ci-push-"));

test("a push with a husky-style hook runs as if nobody measured it: Git through Node works in it, and what it leaves running holds nothing up", { timeout: 60_000 }, async t => {
  const { work, remote, commit, close } = await setup({ calls: true });
  t.after(close);
  const target = { remote, repo: "app" };
  commit("first");
  assert.equal((await gitPush(work, target, ["HEAD:refs/heads/main"], process.env, false)).status, 0);
  mkdirSync(join(work, ".husky/_"), { recursive: true });
  writeFileSync(join(work, ".husky/_/pre-push"), "#!/bin/sh\nnode .husky/pre-push.mjs\n", { mode: 0o755 });
  // Later: Git in what it leaves running, after the push ended.
  writeFileSync(join(work, ".husky/pre-push.mjs"), `import { spawn, spawnSync } from "node:child_process"; import { writeFileSync } from "node:fs";
const { status, stderr } = spawnSync("git", ["fetch", "--quiet", ${JSON.stringify(remote)}, "main"], { encoding: "utf8" });
writeFileSync(".git/hook.json", JSON.stringify({ status, stderr, traces: Object.keys(process.env).filter(name => name.startsWith("GIT_TRACE")) }));
spawn("sh", ["-c", ${JSON.stringify(`sleep 4; git ls-remote ${remote} >/dev/null 2>.git/later.part; mv .git/later.part .git/later`)}], { detached: true, stdio: "ignore" }).unref();\n`);
  execFileSync("git", ["config", "core.hooksPath", ".husky/_"], { cwd: work });
  commit("second");
  const began = Date.now(), { status, times } = await gitPush(work, target, ["HEAD:refs/heads/main"], process.env, false);
  assert.equal(status, 0);
  assert.ok(Date.now() - began < 4_000 && !existsSync(join(work, ".git/later")), "it doesn't wait for what the hook left running");
  assert.deepEqual(JSON.parse(readFileSync(join(work, ".git/hook.json"), "utf8")), { status: 0, stderr: "", traces: [] });
  assert.ok(times?.hostOnly && times.calls.some((call: { name: string }) => call.name === "fetch git-receive-pack"));
  assert.match(renderTimeline(timelineOf([], times, 0)), /This is the host's part of the push\./);
  while (!existsSync(join(work, ".git/later"))) await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(readFileSync(join(work, ".git/later"), "utf8"), "");
});

test("a sign-in helper that leaves a program running with the pipe open holds no push up", { timeout: 60_000 }, async t => {
  const { work, remote, commit, close } = await setup({ calls: true, signIn: "s3cret-token" });
  t.after(close);
  const before = folders();
  // As `git credential-cache` does: its daemon has Git's trace open.
  writeFileSync(join(work, "../git-credential"), "#!/bin/sh\n(exec 9>>\"$GIT_TRACE2_EVENT\"; sleep 5) >/dev/null 2>&1 &\necho username=ci; echo password=s3cret-token\n", { mode: 0o755 });
  const env = { ...process.env, GIT_CONFIG_COUNT: "2", GIT_CONFIG_KEY_0: "credential.helper", GIT_CONFIG_VALUE_0: "", GIT_CONFIG_KEY_1: "credential.helper", GIT_CONFIG_VALUE_1: `!sh '${join(work, "../git-credential")}'` };
  commit("first");
  const began = Date.now(), { status, times } = await gitPush(work, { remote, repo: "app" }, ["HEAD:refs/heads/main"], env, false);
  assert.equal(status, 0);
  assert.ok(Date.now() - began < 5_000, "the push ended with Git");
  assert.ok(times && !times.hostOnly);
  assert.deepEqual(folders().filter(name => !before.includes(name)), [], "the pipe's folder is gone");
});

test("a push says how each of Turborepo's tasks ended, in the order they began", () => {
  const task = (id: string, result: "passed" | "failed" | "reused" | "not run", start: number, ms: number) => ({ name: "$ tsc", start, end: start + ms, task: { id, result, of: 5 } });
  assert.deepEqual(checkEndLines({ check: "turbo run build", result: "passed", spans: [{ name: "node: load ci", start: 0, end: 9 }, task("web#build", "passed", 2000, 640), task("core#build", "reused", 1000, 20)] }),
    ["✓ turbo run build: ran", "  ⚡ core#build: reused, 0.0 s", "  ✓ web#build: ran, 0.6 s", "  and 3 more tasks: their results are in the run's output"]);
  assert.deepEqual(checkEndLines({ check: "turbo run build", result: "failed", failure: { exitCode: 1, lines: ["no"], target: "build" }, spans: [task("core#build", "failed", 1000, 300), ...["a", "b", "c", "d"].map((id, at) => task(id, "not run", 1301 + at, 0))] }),
    ["× turbo run build: failed (exit 1)", "  × core#build: failed, 0.3 s", "  – a: not run", "  – b: not run", "  – c: not run", "  – d: not run", "  no", "  Everything it prints: ci run build"]);
});

test("a push names the files that hold a placeholder, below a check that ran and below a reused one", () => {
  const notes = ["dist/index.js contains the placeholder of SENTRY_DSN, not its value."], line = `  ⚠ ${notes[0]}`;
  assert.deepEqual(checkEndLines({ check: "build", result: "passed", notes }), ["✓ build: ran", line]);
  assert.deepEqual(checkEndLines({ check: "build", result: "reused", commit: "7ffcb8d0", why: "same commit", notes }), ["⚡ build: reused from 7ffcb8d: same commit", line]);
  assert.deepEqual(answeredLines("main", { reused: [{ check: "build", commit: "7ffcb8d0", why: "same commit", notes }] }).slice(0, 2), ["⚡ build: reused from 7ffcb8d: same commit", line]);
});
