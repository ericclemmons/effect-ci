export type ContainerInstance =
  | "lite" | "standard-1" | "standard-2" | "standard-3" | "standard-4"
  | { readonly vcpu: number; readonly memoryMib: number; readonly diskMb: number }

const namedInstances = {
  lite: { vcpu: 0.0625, memoryMib: 256, diskMb: 2000 },
  "standard-1": { vcpu: 0.5, memoryMib: 4096, diskMb: 8000 },
  "standard-2": { vcpu: 1, memoryMib: 6144, diskMb: 12000 },
  "standard-3": { vcpu: 2, memoryMib: 8192, diskMb: 16000 },
  "standard-4": { vcpu: 4, memoryMib: 12288, diskMb: 20000 },
} as const
export const instanceSize = (instance: ContainerInstance) => typeof instance === "string" ? namedInstances[instance] : instance

/** What a Container has used since it started. Running totals: a report sent twice counts once. */
export interface ContainerUsage {
  readonly id: string
  readonly seconds: number
  /** By the Container's own counter; undefined when it didn't answer. */
  readonly cpuSeconds?: number
  readonly instance: ContainerInstance
  /** It stopped: this is its last report. */
  readonly done: boolean
}

interface Meter { readonly at: number; readonly instance: ContainerInstance }

/** CPU seconds from cgroup v2's `usage_usec`, else from `/proc/stat` (1/100 s): user, nice, system, irq, softirq. */
export const parseCpuSeconds = (text: string): number | undefined => {
  const usage = /^usage_usec (\d+)$/m.exec(text)
  if (usage) return Number(usage[1]) / 1e6
  const stat = /^cpu +(\d+) (\d+) (\d+) \d+ \d+ (\d+) (\d+)/m.exec(text)
  return stat ? stat.slice(1).reduce((sum, ticks) => sum + Number(ticks), 0) / 100 : undefined
}

const cpuSeconds = async (container: Container): Promise<number | undefined> => {
  const read = container.exec(["cat", "/sys/fs/cgroup/cpu.stat", "/proc/stat"]).then(run => run.output())
    .then(output => parseCpuSeconds(new TextDecoder().decode(output.stdout)))
  // A Container that hangs must still be stopped.
  return Promise.race([read, new Promise<undefined>(resolve => setTimeout(resolve, 1000))]).catch(() => undefined)
}

/** `container`, telling `report` what it uses: when it starts, on `progress`, and once it is destroyed.
 * Reports are best effort and never fail what they measure. */
export const meteredContainer = (container: Container, options: {
  readonly id: string
  readonly storage: Pick<DurableObjectStorage, "get" | "put" | "delete">
  readonly waitUntil: (work: Promise<unknown>) => void
  readonly report: (usage: ContainerUsage) => Promise<void>
}) => {
  const { id, storage, waitUntil } = options
  const send = (meter: Meter, seconds: number, cpu: number | undefined, done: boolean) =>
    options.report({ id: `${id}:${meter.at}`, seconds, ...(cpu === undefined ? {} : { cpuSeconds: cpu }), instance: meter.instance, done })
      .catch(error => console.warn("[container-meter] not reported", String(error)))
  const read = async () => {
    const meter = container.running ? await storage.get<Meter>("meter") : undefined
    if (!meter) return undefined
    const cpu = await cpuSeconds(container)
    return { meter, seconds: (Date.now() - meter.at) / 1000, cpu }
  }
  const start: Container["start"] = startup => {
    container.start(startup)
    const meter: Meter = { at: Date.now(), instance: startup!.instance as ContainerInstance }
    waitUntil(Promise.all([storage.put("meter", meter), send(meter, 0, undefined, false)]))
  }
  const destroy: Container["destroy"] = async reason => {
    const used = await read()
    await container.destroy(reason)
    if (!used) return
    if ((await storage.get<Meter>("meter"))?.at === used.meter.at) await storage.delete("meter")
    waitUntil(send(used.meter, used.seconds, used.cpu, true))
  }
  return {
    container: new Proxy(container, { get: (target, key) => {
      if (key === "start") return start
      if (key === "destroy") return destroy
      // Native methods and getters need the real Container as `this`.
      const value = Reflect.get(target, key, target) as unknown
      return typeof value === "function" ? value.bind(target) : value
    } }),
    progress: async () => { const used = await read(); if (used && container.running) await send(used.meter, used.seconds, used.cpu, false) },
  }
}
