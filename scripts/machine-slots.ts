// Test processes running at once on this machine, across every shard and runner that shares it.
// The host gives each shard a Container of its own, but a GitHub runner (or a laptop) runs the whole
// workflow, every shard at once, on one machine. Each process takes a slot first; a shard alone
// on its machine still gets them all.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { availableParallelism, tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"

/** One per CPU, at most 4: a Container may report its host's CPUs, not its own 4 vCPU, and holds 4 GiB. */
export const machineSlots = Math.max(1, Number(process.env.TEST_MACHINE_SLOTS ?? Math.min(4, availableParallelism())))
const directory = join(tmpdir(), "effect-ci-test-slots")

const alive = (pid: number) => {
  try { process.kill(pid, 0); return true } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM" }
}

/** Waits for a free slot (mkdir is atomic) and returns its release. A slot whose holder died is free. */
export const acquire = async (): Promise<() => void> => {
  mkdirSync(directory, { recursive: true })
  for (;;) {
    for (let slot = 0; slot < machineSlots; slot++) {
      const path = join(directory, String(slot))
      try {
        mkdirSync(path)
      } catch {
        let owner = 0
        try { owner = Number(readFileSync(join(path, "pid"), "utf8")) } catch {}
        if (owner > 0 && !alive(owner)) rmSync(path, { recursive: true, force: true })
        continue
      }
      writeFileSync(join(path, "pid"), String(process.pid))
      return () => rmSync(path, { recursive: true, force: true })
    }
    await sleep(100)
  }
}
