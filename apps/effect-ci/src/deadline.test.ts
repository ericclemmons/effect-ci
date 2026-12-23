import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import test from "node:test";
import { runMatrix } from "./git-compat.test-support.ts";
import { listen, setup } from "./git-host.test-support.ts";

// Killing git leaves git-remote-http holding its output: the deadline must end the whole group.
test("a git command that hangs fails at its deadline, naming the command and its processes, not its sign-in", { timeout: 30_000 }, async t => {
  const silent = createServer(() => { /* never answers */ });
  const port = await listen(silent);
  t.after(() => { silent.closeAllConnections(); silent.close(); });
  const remote = `http://127.0.0.1:${port}/app.git`;
  const started = Date.now();
  const [result] = await runMatrix({ name: "silent", remote, seed: remote, config: ["http.extraHeader=Authorization: Bearer canary"] }, { only: /^push new branch$/, timeoutMs: 1000 });
  assert.ok(Date.now() - started < 10_000);
  assert.equal(result!.ok, false);
  assert.match(result!.detail, /timed out after 1000 ms: git push http:\/\/127\.0\.0\.1:\d+\/app\.git HEAD:refs\/heads\//);
  assert.match(result!.detail, /git-remote-http/);
  assert.doesNotMatch(result!.detail, /canary/);
});

test("a binary file that happens to say \"ship\" is not an approval: its push ends", { timeout: 30_000 }, async t => {
  const context = await setup();
  t.after(context.close);
  const bytes = Buffer.concat([Buffer.from([0]), randomBytes(4096), Buffer.from("ship")]);
  writeFileSync(join(context.work, "large.bin"), bytes);
  context.commit("large");
  const run = await context.run(context.work, ["push", "--progress", context.remote, "HEAD:refs/heads/large"], { timeout: 10_000 });
  assert.equal(run.status, 0, run.output);
});

// `--progress`, as in a terminal: without one, a push ends by itself once its run only waits for a person.
test("a push nobody answers ends at its deadline, and closing the host lets the process exit", { timeout: 30_000 }, async t => {
  const context = await setup();
  context.commit("ship");
  const run = await context.run(context.work, ["push", "--progress", context.remote, "HEAD:refs/heads/waits"], { timeout: 3000 });
  await context.close();
  assert.equal(run.status, null);
  assert.match(run.output, /Approval requested[^]*timed out after 3000 ms: git push/);
  // No request, stream or timer of the host's is left (the runner's own aside).
  for (let tries = 0; tries < 50 && process.getActiveResourcesInfo().includes("TCPSocketWrap"); tries++) await new Promise(resolve => setTimeout(resolve, 20));
  assert.ok(!process.getActiveResourcesInfo().includes("TCPSocketWrap"));
  t.diagnostic(`left: ${process.getActiveResourcesInfo().join(" ")}`);
});
