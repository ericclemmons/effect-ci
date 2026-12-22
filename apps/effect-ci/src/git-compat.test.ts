// The Git compatibility matrix, locally: every case against a plain Git server, and
// through the host over storage that answers like live Artifacts. The same cases run
// against live Artifacts and a deployed host in scripts/git-compat-live.ts.
// GIT_COMPAT_GIT=/path/to/git runs them with another git.
import assert from "node:assert/strict";
import test from "node:test";
import { matrixTable, runMatrix, type Result } from "./git-compat.test-support.ts";
import { setup } from "./git-host.test-support.ts";

const git = process.env.GIT_COMPAT_GIT;
const report = (results: ReadonlyArray<Result>) =>
  results.filter(result => !result.ok).map(result => `✗ ${result.target}: ${result.case}\n${result.detail}`).join("\n\n");

// Four tests, each with a quarter of the cases and a host of its own, so a test run can split them.
const parts = 4;
// Every case takes under a few seconds, more than 20 on an overloaded machine (a 16 MB push). A git command
// that takes this long hung: it fails with its name, output and processes.
const timeoutMs = 60_000;
for (let part = 0; part < parts; part++)
test(`git compatibility (${part + 1}/${parts}): a plain Git server and the host answer every git command alike`, { timeout: 240_000 }, async t => {
  const context = await setup();
  t.after(context.close);
  const plain = context.plainRemote("plain");
  const select = (_: unknown, index: number) => index % parts === part;
  const [server, host] = await Promise.all([
    // A repository per case: http-backend races itself when one case deletes or moves a ref another case's push or
    // clone is reading ("bad object refs/heads/…", or "not our ref" on a protocol v0 clone, on a loaded machine).
    runMatrix({ name: "plain git", remote: plain, seed: plain }, { ...(git ? { git } : {}), concurrency: 8, timeoutMs, select,
      perCase: slug => { const remote = context.plainRemote(`plain-${slug}`); return { name: "plain git", remote, seed: remote }; } }),
    runMatrix({ name: "host", remote: context.remote, seed: context.plainRemote("app"), host: "green" }, { ...(git ? { git } : {}), concurrency: 8, timeoutMs, select,
      perCase: slug => { const seed = context.plainRemote(`host-${slug}`); return { name: "host", remote: context.hostRemote(`host-${slug}`), seed, host: "green" }; } }),
  ]);
  t.diagnostic(`\n${matrixTable([{ title: "plain git", results: server }, { title: "host", results: host }])}`);
  assert.equal(report(server), "", "the cases hold against plain Git");
  assert.equal(report(host), "");
  assert.equal(context.seen.quiet, 0, "the host never asks storage for a quiet push");
});
