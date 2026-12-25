import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { filesTree, signedSteps } from "./sign-checks.ts"

test("the signed tree is the one a commit of all files gets, and nothing is staged for it", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "effect-ci-tree-test-")), git = (...args: ReadonlyArray<string>) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd, encoding: "utf8" }).trim()
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  git("init", "-q")
  writeFileSync(join(cwd, ".gitignore"), "dist\n"); writeFileSync(join(cwd, "a.txt"), "one"); git("add", "."); git("commit", "-qm", "one")
  assert.equal(filesTree(cwd), git("rev-parse", "HEAD^{tree}"))
  writeFileSync(join(cwd, "a.txt"), "two"); writeFileSync(join(cwd, "b.txt"), "new"); writeFileSync(join(cwd, "dist"), "ignored")
  const before = git("status", "--porcelain"), tree = filesTree(cwd)
  assert.equal(git("status", "--porcelain"), before)
  git("add", "-A"); git("commit", "-qm", "two")
  assert.equal(tree, git("rev-parse", "HEAD^{tree}"))
})

test("only a pass that says something about the files is signed", () => {
  const node = (id: string, more = {}) => ({ id, status: "complete", signed: true, secrets: [], ...more })
  assert.deepEqual(signedSteps({ nodes: [node("ran"), node("reused", { status: "reused" }), node("failed", { status: "failed" }), node("skipped", { status: "skipped" }), node("unsigned", { signed: undefined }),
    node("always", { always: true }), node("some events", { condition: {} }), node("secret", { secrets: ["TOKEN"] }), node("asks", { approvals: [{}] })] } as never), ["ran", "reused"])
})
