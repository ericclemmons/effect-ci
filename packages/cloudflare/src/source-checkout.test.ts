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
