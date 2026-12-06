import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import {
  matchesInputEvidence, readInputEvidenceRecords, writeInputEvidenceRecords,
  type InputEvidence, type SignedInputEvidence,
} from "./input-evidence.ts"

const repository = (t: test.TestContext) => {
  const cwd = mkdtempSync(join(tmpdir(), "effect-ci-input-evidence-unit-"))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  execFileSync("git", ["init", "--quiet", "--initial-branch=main"], { cwd })
  return cwd
}

test("a traced directory listing matches though Vite+ leaves out .git", t => {
  const cwd = repository(t)
  writeFileSync(join(cwd, "a.ts"), "export {}\n")
  const evidence: InputEvidence = { root: ".", inputs: { ".": { type: "dir", entries: ["a.ts"] } }, env: {} }
  assert.equal(matchesInputEvidence(cwd, evidence), true)
  // A worktree's .git is a file; it is left out too.
  rmSync(join(cwd, ".git"), { recursive: true })
  writeFileSync(join(cwd, ".git"), "gitdir: /elsewhere\n")
  assert.equal(matchesInputEvidence(cwd, evidence), true)
  // Any other new entry is still a mismatch.
  mkdirSync(join(cwd, "b"))
  assert.equal(matchesInputEvidence(cwd, evidence), false)
})

test("records larger than ARG_MAX and the 1 MB read buffer round-trip", t => {
  const cwd = repository(t)
  // About 6 MB: past macOS ARG_MAX (1 MB), Linux's 128 KB per argument and execFileSync's 1 MB default buffer.
  const inputs = Object.fromEntries(Array.from({ length: 60_000 }, (_, index) =>
    [`node_modules/.pnpm/package-${index}/index.js`, { type: "file" as const, sha256: "a".repeat(64) }]))
  const records: SignedInputEvidence[] = [{ evidence: { root: ".", inputs, env: {} }, signature: "signature" }]
  writeInputEvidenceRecords({ cwd }, "lint", records)
  const read = readInputEvidenceRecords({ cwd }, "lint")
  assert.equal(read.length, 1)
  assert.equal(Object.keys(read[0]!.evidence.inputs).length, 60_000)
  assert.deepEqual(readInputEvidenceRecords({ cwd }, "typecheck"), [])
})
