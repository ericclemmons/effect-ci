import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"

test("one machine slot: a second holder waits for the first, and a dead holder's slot is free", async () => {
  const directory = mkdtempSync(join(tmpdir(), "effect-ci-slots-test-"))
  try {
    process.env.TMPDIR = directory
    process.env.TEST_MACHINE_SLOTS = "1"
    const { acquire, machineSlots } = await import("./machine-slots.ts")
    assert.equal(machineSlots, 1)
    const first = await acquire()
    let second = false
    const waiting = acquire().then(release => { second = true; return release })
    await new Promise(resolve => setTimeout(resolve, 300))
    assert.equal(second, false, "the only slot is held")
    first()
    ;(await waiting)()
    assert.equal(second, true)
    // A slot left by a process that died is taken over.
    const dead = spawnSync(process.execPath, ["-e", "console.log(process.pid)"], { encoding: "utf8" }).stdout.trim()
    mkdirSync(join(directory, "effect-ci-test-slots", "0"))
    writeFileSync(join(directory, "effect-ci-test-slots", "0", "pid"), dead)
    ;(await acquire())()
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})
