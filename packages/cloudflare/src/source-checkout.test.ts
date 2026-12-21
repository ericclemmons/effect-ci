import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { bakedNodeModulesCheck } from "./source-checkout.ts"

const baked = (checkout: string, marker: string) => {
  try { execFileSync("sh", ["-c", bakedNodeModulesCheck, "sh", checkout, marker], { stdio: "ignore" }); return true }
  catch { return false }
}

test("a checkout keeps an image's node_modules only for the exact lockfile it was installed from", () => {
  const root = mkdtempSync(join(tmpdir(), "effect-ci-baked-"))
  try {
    const checkout = join(root, "repository"), marker = join(root, "marker")
    mkdirSync(join(checkout, "node_modules"), { recursive: true })
    writeFileSync(join(checkout, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n")
    // No marker: an ordinary image, whose node_modules (if any) git clean removes.
    assert.equal(baked(checkout, marker), false)
    writeFileSync(marker, `pnpm-lock.yaml ${createHash("sha256").update("lockfileVersion: '9.0'\n").digest("hex")}\n`)
    assert.equal(baked(checkout, marker), true)
    // A branch that changed its lockfile installs from scratch.
    writeFileSync(join(checkout, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\nchanged: true\n")
    assert.equal(baked(checkout, marker), false)
    // A project with no such lockfile, or nothing baked, never keeps one.
    rmSync(join(checkout, "pnpm-lock.yaml"))
    assert.equal(baked(checkout, marker), false)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test("a check restored from a stale main snapshot checks out exactly its commit's tree, fetching only the commits after the snapshot", async () => {
  const { restoredBaseline, cleanCheckoutCommand } = await import("./source-checkout.ts")
  const root = mkdtempSync(join(tmpdir(), "effect-ci-restored-"))
  const git = (cwd: string, ...args: Array<string>) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim()
  const run = async (argv: ReadonlyArray<string>) => {
    try { return { exitCode: 0, stdout: execFileSync(argv[0]!, argv.slice(1), { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }) } }
    catch (error) { return { exitCode: (error as { status?: number }).status ?? 1, stdout: "" } }
  }
  try {
    const upstream = join(root, "upstream"); mkdirSync(upstream)
    git(upstream, "init", "-q", "-b", "main"); git(upstream, "config", "user.email", "ci@example.com"); git(upstream, "config", "user.name", "ci")
    writeFileSync(join(upstream, "big.txt"), "x".repeat(200_000)); writeFileSync(join(upstream, "kept.txt"), "kept\n")
    const commits: Array<string> = []
    for (let index = 0; index < 12; index++) {
      writeFileSync(join(upstream, "count.txt"), `${index}\n`)
      if (index === 6) rmSync(join(upstream, "kept.txt"))
      git(upstream, "add", "-A"); git(upstream, "commit", "-q", "-m", `commit ${index}`); commits.push(git(upstream, "rev-parse", "HEAD"))
    }
    const [snapshot, revision] = [commits[1]!, commits[11]!]
    const ancestors = commits.slice(0, 11).reverse()
    // The snapshot: a shallow checkout of an older main, with a stray file and an edit on top.
    const workspace = join(root, "workspace"); mkdirSync(workspace)
    git(workspace, "init", "-q"); git(workspace, "fetch", "-q", "--no-tags", "--depth=1", `file://${upstream}`, snapshot); git(workspace, "checkout", "-q", "FETCH_HEAD")
    writeFileSync(join(workspace, "stray.txt"), "stray\n"); writeFileSync(join(workspace, "count.txt"), "edited\n")

    assert.equal(await restoredBaseline(run, workspace, revision, ancestors), snapshot)
    git(workspace, "fetch", "-q", "--no-tags", `file://${upstream}`, revision)
    git(workspace, "checkout", "-q", "--force", "FETCH_HEAD")
    execFileSync(cleanCheckoutCommand(workspace)[0]!, cleanCheckoutCommand(workspace).slice(1))

    assert.equal(git(workspace, "rev-parse", "HEAD^{tree}"), git(upstream, "rev-parse", `${revision}^{tree}`))
    assert.equal(git(workspace, "status", "--porcelain"), "")
    // Only the delta came: still shallow at the snapshot, nothing older than it fetched.
    assert.equal(git(workspace, "rev-parse", "--is-shallow-repository"), "true")
    assert.throws(() => git(workspace, "cat-file", "-e", commits[0]!))

    // A snapshot that is not an ancestor (another branch, or newer than the revision) pins nothing.
    assert.equal(await restoredBaseline(run, workspace, commits[3]!, commits.slice(0, 3).reverse()), undefined)
  } finally { rmSync(root, { recursive: true, force: true }) }
})
