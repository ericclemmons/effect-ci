import assert from "node:assert/strict"
import { execFileSync, spawn, spawnSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { capturedCommand, readCapturedCommand } from "./captured-command.ts"
import { checkOutcome, type CheckOutcome } from "./check-launch.ts"
import { describeStall, overdueAfter, progressed, StallWatch, slowAfter, stalledExitCode, stallScripts, unknownOverdueMs, usualWall, type StepTime } from "./stall.ts"

const at = (ms: number): StepTime => ({ ms, wall: ms + 2000 })

test("a command's deadline comes from its own past runs, with a generous default", () => {
  assert.equal(usualWall([]), undefined)
  assert.equal(overdueAfter([]), unknownOverdueMs)
  // Its longest run counts, not its usual one: a cold run is no stall.
  assert.equal(overdueAfter([at(12_000), at(12_000), at(60_000)]), 90_000)
  assert.equal(usualWall([at(12_000), at(12_000), at(60_000)]), 14_000)
  assert.equal(overdueAfter([at(100)]), 20_000)
  assert.equal(slowAfter(12_000), 22_000)
})

test("output, CPU, I/O or network is progress; next to nothing of each is not", () => {
  const still = { cpu: 1000, io: 1e9, net: 5000, out: 40 }
  assert.equal(progressed(still, { cpu: 1020, io: 1e9 + 90_000, net: 6000, out: 40 }, 30_000), false)
  assert.equal(progressed(still, { ...still, out: 41 }, 30_000), true)
  assert.equal(progressed(still, { ...still, cpu: 1200 }, 30_000), true)
  assert.equal(progressed(still, { ...still, io: 1e9 + 2e6 }, 30_000), true)
  assert.equal(progressed(still, { ...still, net: 100_000 }, 30_000), true)
})

test("a diagnosis redacts command lines, and names processes only when it can't", () => {
  const text = "P\t10\t1\tS\t1\t100\tdo_wait\tsh\tsh -c deploy --token hunter22\x01key \nP\t11\t10\tR\t250\t204800\t0\tnode\tnode server.js \nM\tMemTotal:\t8388608\nM\tMemAvailable:\t4194304\nO\nlast"
  const redacted = describeStall(text, value => value.replaceAll("hunter22\nkey", "[REDACTED]"))
  assert.deepEqual(redacted.lines, ["Memory: 4.0 GiB free of 8.0 GiB", "Processes:",
    "  10 sh -c deploy --token [REDACTED] · sleeping in do_wait, 0.0 s CPU, 0 MB", "    11 node server.js · running, 2.5 s CPU, 200 MB"])
  assert.equal(redacted.output, "last")
  assert.ok(!describeStall(text, undefined).lines.join("\n").includes("hunter22"))
})

const docker = spawnSync("docker", ["image", "inspect", "node:24"], { stdio: "ignore" }).status === 0

/** A command in a real Linux container, watched as the host watches it, on a clock ten times as fast. */
const watched = async (command: string, options: { readonly kill?: "container" | "capture"; readonly secret?: string; readonly forget?: boolean; readonly times?: ReadonlyArray<StepTime> } = {}) => {
  const id = execFileSync("docker", ["run", "-d", "--init", "node:24", "sleep", "300"], { encoding: "utf8" }).trim()
  let running = true
  const stored = new Map<string, unknown>()
  let alarm: number | null = null
  const began = Date.now(), now = () => began + (Date.now() - began) * 10
  let lost: () => void = () => {}
  const container = {
    get running() { return running },
    monitor: () => new Promise<void>(resolve => { lost = () => { running = false; resolve() } }),
    exec: async (argv: readonly string[]) => ({ output: () => new Promise<{ exitCode: number; stdout: ArrayBuffer; stderr: ArrayBuffer }>(resolve => {
      const child = spawn("docker", ["exec", ...(options.secret ? ["-e", `SECRET=${options.secret}`] : []), id, ...argv], { stdio: ["ignore", "pipe", "pipe"] })
      const parts: Record<"stdout" | "stderr", Buffer[]> = { stdout: [], stderr: [] }
      for (const name of ["stdout", "stderr"] as const) child[name].on("data", bytes => parts[name].push(bytes))
      // A Container that is gone never answers its exec, as on the host.
      child.on("close", code => { if (running) resolve({ exitCode: code!, stdout: Uint8Array.from(Buffer.concat(parts.stdout)).buffer, stderr: Uint8Array.from(Buffer.concat(parts.stderr)).buffer }) })
    }) }),
  }
  const make = () => new StallWatch({ now, container: () => container, secrets: () => [],
    storage: { get: async (key: string) => stored.get(key), put: async (key: string, value: unknown) => void stored.set(key, value),
      delete: async (key: string) => stored.delete(key), getAlarm: async () => alarm, setAlarm: async (at: number) => { alarm = at } } as unknown as DurableObjectStorage,
    interrupt: async () => { running = false } })
  let stall = make()
  const directory = `/tmp/effect-ci-check-${randomUUID()}`
  const redact = (text: string) => options.secret ? text.replaceAll(options.secret, "[REDACTED]") : text
  try {
    const capturing = capturedCommand({ argv: ["/bin/sh", "-c", command], directory, retain: true, running: () => running, exec: container.exec,
      ...(options.secret ? { redactEnv: ["SECRET"] } : {}) })
    const text = (bytes: ArrayBuffer) => redact(new TextDecoder().decode(bytes))
    const ended = async (signal: Promise<"lost" | "finished">) => {
      const result = await signal === "finished" ? await readCapturedCommand({ directory, running: () => running, exec: container.exec }) : undefined
      if (!result) throw Error("Container or process gone")
      return result
    }
    const races = [capturing, ended(stall.begin("k", { stepId: "test 4 of 6", directory, redact, times: async () => options.times ?? [at(1000)] }))]
    let outcome: CheckOutcome | undefined
    if (options.forget) {
      while (!stored.size) await new Promise(resolve => setTimeout(resolve, 5))
      stall = make()
      races.push(ended(stall.resume("k")))
    }
    void Promise.race(races).then(({ exitCode, stdout, stderr }) => checkOutcome({ exitCode, stdout: text(stdout), stderr: text(stderr) }),
      error => ({ error: String(error) })).then(result => { outcome = result })
    if (options.kill) setTimeout(() => {
      if (options.kill === "container") { execFileSync("docker", ["kill", id]); lost() }
      else execFileSync("docker", ["exec", id, "sh", "-c", `kill -9 $(cat ${directory}/pid)`])
    }, 1000)
    while (!outcome) {
      await new Promise(resolve => setTimeout(resolve, 20))
      if (alarm !== null && alarm <= now()) { alarm = null; await stall.check() }
    }
    return { ...await stall.settle("k", outcome), realMs: Date.now() - began, left: stored.size }
  } finally { spawnSync("docker", ["rm", "-f", id], { stdio: "ignore" }) }
}
const inDocker = { skip: docker ? false : "needs Docker and the node:24 image", timeout: 60_000 }
const report = (outcome: CheckOutcome) => { assert.ok("exitCode" in outcome, JSON.stringify(outcome)); return outcome }

test("a command that stopped working past its usual time is stopped and says what it was doing", inDocker, async () => {
  const { outcome, ms, left } = await watched(`echo started; node -e 'setInterval(()=>{},1e6)' "$SECRET"; echo never`, { secret: "hunter22" })
  const { exitCode, stdout } = report(outcome)
  assert.equal(exitCode, stalledExitCode)
  assert.match(stdout, /^started\neffect-ci: test 4 of 6 stalled: no output, CPU or I\/O for 1m/)
  assert.match(stdout, /usually 3 s/)
  assert.match(stdout, /Memory: [\d.]+ GiB free of/)
  assert.match(stdout, /node -e setInterval\(\(\)=>\{\},1e6\) \[REDACTED\] · sleeping/)
  assert.ok(!stdout.includes("hunter22") && !/^never$/m.test(stdout), stdout)
  assert.ok(!stdout.includes("--redact-env"), "the host's own processes are not shown")
  assert.equal(ms, undefined, "a stall is no usual time")
  assert.equal(left, 0)
})

test("what a stalled command left in the background is stopped with it", inDocker, async () => {
  const { stdout } = report((await watched("(setsid sleep 250 &) ; echo parent; sleep 200")).outcome)
  assert.match(stdout, /^parent\neffect-ci: test 4 of 6 stalled/)
})

test("slow alone never stops a command: it works on, or prints, past its deadline", inDocker, async () => {
  const busy = report((await watched("end=$(($(date +%s) + 12)); while [ $(date +%s) -lt $end ]; do :; done; echo done")).outcome)
  assert.deepEqual([busy.exitCode, busy.stdout], [0, "done\n"])
  // Its output is held back by the redacting filter until it ends: what the filter read counts.
  const printing = await watched("for i in 1 2 3 4 5 6 7 8 9 10 11 12; do echo $i; sleep 1; done", { secret: "hunter22" })
  assert.equal(report(printing.outcome).exitCode, 0)
  assert.ok(printing.ms! > 100_000)
})

test("a command whose Container or process is gone is lost at once, never a stall", inDocker, async () => {
  const container = await watched("sleep 200", { kill: "container", times: [] })
  assert.deepEqual(container.outcome, { error: "Error: Container or process gone" })
  assert.ok(container.realMs < 5000, `${container.realMs} ms`)
  assert.ok("error" in (await watched("sleep 200", { kill: "capture" })).outcome)
})

test("a next incarnation goes on watching, without the secrets it no longer knows", inDocker, async () => {
  const { stdout } = report((await watched(`node -e 'setInterval(()=>{},1e6)' "$SECRET"`, { secret: "hunter22", forget: true })).outcome)
  assert.match(stdout, /stalled/)
  assert.match(stdout, /\d+ (node|MainThread) · sleeping/)
  assert.ok(!stdout.includes("hunter22"))
})

test("the scripts are valid POSIX sh", () => {
  for (const script of Object.values(stallScripts)) assert.equal(spawnSync("/bin/sh", ["-n", "-c", script]).status, 0)
})
