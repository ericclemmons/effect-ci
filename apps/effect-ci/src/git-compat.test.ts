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

test("git compatibility: a plain Git server and the host answer every git command alike", { timeout: 180_000 }, async t => {
  const context = await setup();
  t.after(context.close);
  const plain = context.plainRemote("plain");
  const [server, host] = await Promise.all([
    // A bare repository per case against plain Git: its http-backend races itself when one case deletes a ref
    // another case's push is reading ("remote: fatal: bad object refs/heads/…" on a loaded machine).
    runMatrix({ name: "plain git", remote: plain, seed: plain }, { ...(git ? { git } : {}), concurrency: 8,
      perCase: slug => { const remote = context.plainRemote(`plain-${slug}`); return { name: "plain git", remote, seed: remote }; } }),
    runMatrix({ name: "host", remote: context.remote, seed: context.plainRemote("app"), host: "green" }, { ...(git ? { git } : {}), concurrency: 8 }),
  ]);
  t.diagnostic(`\n${matrixTable([{ title: "plain git", results: server }, { title: "host", results: host }])}`);
  assert.equal(report(server), "", "the cases hold against plain Git");
  assert.equal(report(host), "");
  assert.equal(context.seen.quiet, 0, "the host never asks storage for a quiet push");
});
