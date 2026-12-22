// A temporary directory a test or script makes must go even when it fails, or $TMPDIR
// fills the laptop (28 GB of starter, tutorial and policy fixtures once).
// This fails on any file that makes one without removing it on every path.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import test from "node:test"

// Every entry says why it keeps its directory. Keep this list tiny.
const keeps: Record<string, string> = {
  "examples/walkthrough/tutorial/verify-local.mjs": "a hand-run proof: its logs and proof.json are the output",
}

const makes = /\bmkdtemp(Sync)?\(/
const removes = /\brm(Sync)?\(/
// Removal that runs when the work throws.
const always = /\bfinally\b|\bafter(Each|All)?\(|\.after\(|onTestFinished\(|process\.on\("exit"|\bdispose\b/

const sources = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard"], { encoding: "utf8" })
  .split("\n")
  .filter((path) => /\.(m?[jt]s|tsx)$/.test(path) && path !== "scripts/temp-cleanup.test.ts" && existsSync(path))

test("every temporary directory is removed, even when the work fails", () => {
  const leaks = sources.filter((path) => {
    if (keeps[path]) return false
    const text = readFileSync(path, "utf8")
    return makes.test(text) && !(removes.test(text) && always.test(text))
  })
  assert.deepEqual(leaks, [], "remove these directories in after(), t.after() or finally")
})

test("the allowlist names only files that still make a directory", () => {
  for (const path of Object.keys(keeps)) assert.match(readFileSync(path, "utf8"), makes, path)
})
