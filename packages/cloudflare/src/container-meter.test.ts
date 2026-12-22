import assert from "node:assert/strict"
import test from "node:test"
import { meteredContainer, parseCpuSeconds, type ContainerUsage } from "./container-meter.ts"

const setup = (cat: () => Promise<string>) => {
  const kept = new Map<string, unknown>(), reports: ContainerUsage[] = [], work: Promise<unknown>[] = [], calls: string[] = []
  const container = new class {
    // Native Containers refuse a call whose `this` isn't the Container.
    #running = false
    get running() { return this.#running }
    start() { calls.push("start"); this.#running = true }
    async destroy() { calls.push("destroy"); this.#running = false }
    async monitor() { return this.#running }
    async exec() { return { output: async () => ({ stdout: new TextEncoder().encode(await cat()) }) } }
  }()
  const metered = meteredContainer(container as unknown as Container, {
    id: "object", waitUntil: promise => { work.push(promise) }, report: async usage => { reports.push(usage) },
    storage: { get: async (key: string) => kept.get(key), put: async (key: string, value: unknown) => { kept.set(key, value) }, delete: async (key: string) => kept.delete(key) } as never,
  })
  return { ...metered, kept, reports, calls, settled: () => Promise.all(work) }
}

test("a Container reports when it starts, while it runs and once it is stopped", async () => {
  let cpu = 5
  const { container, progress, kept, reports, calls, settled } = setup(async () => `usage_usec ${cpu * 1e6}\nuser_usec 1\n`)
  await progress()
  assert.equal(reports.length, 0, "nothing runs yet")
  container.start({ instance: "standard-4" } as never)
  await settled()
  assert.equal(await container.monitor(), true)
  await progress()
  cpu = 9
  await container.destroy()
  await settled()
  assert.deepEqual(calls, ["start", "destroy"])
  assert.deepEqual(reports.map(({ cpuSeconds, done, instance }) => [cpuSeconds, done, instance]), [[undefined, false, "standard-4"], [5, false, "standard-4"], [9, true, "standard-4"]])
  assert.equal(new Set(reports.map(report => report.id)).size, 1)
  assert.equal(kept.size, 0)
  await container.destroy()
  assert.equal(reports.length, 3, "stopped once, counted once")
})

test("a Container that hangs or fails is still stopped and counted, without its CPU", async () => {
  for (const cat of [() => new Promise<string>(() => {}), async () => { throw Error("exec failed") }]) {
    const { container, reports, calls, settled } = setup(cat)
    container.start({ instance: "lite" } as never)
    await settled()
    await container.destroy()
    await settled()
    assert.deepEqual(calls, ["start", "destroy"])
    assert.deepEqual([reports[1]!.done, reports[1]!.cpuSeconds], [true, undefined])
  }
})

test("CPU seconds come from the cgroup, else from every busy column of /proc/stat", () => {
  assert.equal(parseCpuSeconds("usage_usec 2500000\nuser_usec 1\ncpu  100 0 0 0 0 0 0 0\n"), 2.5)
  assert.equal(parseCpuSeconds("cpu  100 10 50 9999 999 20 20 0 0 0\ncpu0 1 1 1 1\n"), 2)
  assert.equal(parseCpuSeconds("cat: not found"), undefined)
})
