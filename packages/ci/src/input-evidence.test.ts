import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import {
  inputEvidenceMismatchAt,
  matchesInputEvidence, readInputEvidenceRecords, writeInputEvidenceRecords,
  type InputEvidence, type SignedInputEvidence, setVariables,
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
  const evidence: InputEvidence = { root: ".", inputs: { ".": { type: "dir", entries: ["a.ts"] } }, env: {}, set: setVariables(process.env) }
  assert.equal(matchesInputEvidence(cwd, evidence), true)
  // A worktree's .git is a file; it is left out too.
  rmSync(join(cwd, ".git"), { recursive: true })
  writeFileSync(join(cwd, ".git"), "gitdir: /elsewhere\n")
  assert.equal(matchesInputEvidence(cwd, evidence), true)
  // Effect CI's own state directory at the root is not project input.
  mkdirSync(join(cwd, ".effect-ci"))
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
  const records: SignedInputEvidence[] = [{ evidence: { root: ".", inputs, env: {}, set: setVariables(process.env) }, signature: "signature" }]
  writeInputEvidenceRecords({ cwd }, "lint", records)
  const read = readInputEvidenceRecords({ cwd }, "lint")
  assert.equal(read.length, 1)
  assert.equal(Object.keys(read[0]!.evidence.inputs).length, 60_000)
  assert.deepEqual(readInputEvidenceRecords({ cwd }, "typecheck"), [])
})

test("an installed file counts by content, with the lockfile and package manager", t => {
  const cwd = repository(t)
  writeFileSync(join(cwd, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n")
  writeFileSync(join(cwd, "package.json"), JSON.stringify({ packageManager: "pnpm@10.18.0" }))
  const evidence: InputEvidence = {
    root: ".",
    inputs: {},
    env: {}, set: setVariables(process.env),
    lockfile: { path: "pnpm-lock.yaml", sha256: createHash("sha256").update("lockfileVersion: '9.0'\n").digest("hex"), packageManager: "pnpm@10.18.0", filesCompared: true },
  }
  assert.equal(inputEvidenceMismatchAt(cwd, evidence), undefined)
  writeFileSync(join(cwd, "package.json"), JSON.stringify({ packageManager: "pnpm@10.19.0" }))
  assert.equal(inputEvidenceMismatchAt(cwd, evidence), "package manager pnpm@10.19.0, not pnpm@10.18.0")
  writeFileSync(join(cwd, "package.json"), JSON.stringify({ packageManager: "pnpm@10.18.0" }))
  writeFileSync(join(cwd, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n# changed\n")
  assert.equal(inputEvidenceMismatchAt(cwd, evidence), "lockfile pnpm-lock.yaml changed")
  writeFileSync(join(cwd, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n")
  const listed = { ...evidence, inputs: { "test/node_modules/dep/index.js": { type: "file" as const, sha256: "0".repeat(64) } } }
  assert.equal(inputEvidenceMismatchAt(cwd, listed), "test/node_modules/dep/index.js is missing")
  // From before installed files were recorded: an install script may have generated one.
  const { filesCompared: _, ...older } = evidence.lockfile!
  assert.equal(inputEvidenceMismatchAt(cwd, { ...evidence, lockfile: older }), "recorded before installed files were compared")
})

test("an input of a type this version doesn't know never matches", () => {
  const root = mkdtempSync(join(tmpdir(), "effect-ci-unknown-input-"))
  try {
    const evidence = { root: ".", inputs: { "a.txt": { type: "link" } }, env: {}, set: [] } as unknown as InputEvidence
    assert.match(inputEvidenceMismatchAt(root, evidence) ?? "", /can't compare/)
  } finally { rmSync(root, { recursive: true, force: true }) }
})
