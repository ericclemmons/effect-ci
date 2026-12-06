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
  const records: SignedInputEvidence[] = [{ evidence: { root: ".", inputs, env: {} }, signature: "signature" }]
  writeInputEvidenceRecords({ cwd }, "lint", records)
  const read = readInputEvidenceRecords({ cwd }, "lint")
  assert.equal(read.length, 1)
  assert.equal(Object.keys(read[0]!.evidence.inputs).length, 60_000)
  assert.deepEqual(readInputEvidenceRecords({ cwd }, "typecheck"), [])
})

test("node_modules is covered by the lockfile and package manager, not by its files", t => {
  const cwd = repository(t)
  writeFileSync(join(cwd, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n")
  writeFileSync(join(cwd, "package.json"), JSON.stringify({ packageManager: "pnpm@10.18.0" }))
  const evidence: InputEvidence = {
    root: ".",
    // As traced on macOS: a darwin-arm64 native package, absent from a Linux install.
    inputs: {
      "node_modules/.pnpm/@oxlint+darwin-arm64@1.0.0/node_modules/@oxlint/darwin-arm64/oxlint": { type: "file", sha256: "0".repeat(64) },
      "node_modules/.pnpm": { type: "dir", entries: ["@oxlint+darwin-arm64@1.0.0"] },
    },
    env: {},
    lockfile: { path: "pnpm-lock.yaml", sha256: createHash("sha256").update("lockfileVersion: '9.0'\n").digest("hex"), packageManager: "pnpm@10.18.0" },
  }
  assert.equal(inputEvidenceMismatchAt(cwd, evidence), undefined)
  writeFileSync(join(cwd, "package.json"), JSON.stringify({ packageManager: "pnpm@10.19.0" }))
  assert.equal(inputEvidenceMismatchAt(cwd, evidence), "package manager pnpm@10.19.0, not pnpm@10.18.0")
  writeFileSync(join(cwd, "package.json"), JSON.stringify({ packageManager: "pnpm@10.18.0" }))
  writeFileSync(join(cwd, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n# changed\n")
  assert.equal(inputEvidenceMismatchAt(cwd, evidence), "lockfile pnpm-lock.yaml changed")
  // Without lockfile evidence, node_modules files are still compared one by one.
  const { lockfile: _, ...uncovered } = evidence
  assert.match(inputEvidenceMismatchAt(cwd, uncovered) ?? "", /node_modules/)
})
