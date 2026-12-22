// `ci push`'s own Git against the host's Git endpoint: what `ci profile` says of the push, and what it never holds.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { renderTimeline, timelineOf } from "../../../packages/cli/src/profile.ts";
import { setup } from "./git-host.test-support.ts";

// Not checked with the Worker's types.
const { gitPush } = await import(new URL("../../../packages/cli/src/push.ts", import.meta.url).href);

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
