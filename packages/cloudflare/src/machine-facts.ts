/** What may make one Container slower than the next: Cloudflare picks the machine. Never its address or an id. */
export interface MachineFacts {
  readonly cpus: number
  readonly model?: string
  /** A fixed count in the shell, right after the start: more means a slower or busier machine. */
  readonly cpuMs: number
  readonly location?: string
  readonly size: string
  readonly from: MachineSource
}
export type MachineSource = "a saved workspace" | "the prepared copy" | "an image that has everything" | "its image, nothing prepared"

/** About 20 ms. An image without GNU `date` or `nproc` says nothing. */
export const machineScript = [
  "a=$(date +%s%3N); i=0; while [ $i -lt 10000 ]; do i=$((i+1)); done; b=$(date +%s%3N)",
  // https://developers.cloudflare.com/containers/platform-details/environment-variables/
  `echo "effect-ci-machine $((b-a)) $(nproc) \${CLOUDFLARE_LOCATION:-?} $(sed -n 's/^model name[^:]*: *//p' /proc/cpuinfo | head -n 1)"`,
].join("\n")

/** The image wrote this, so only what looks like each fact is taken. */
export const machineFacts = (stdout: string, size: string, from: MachineSource): MachineFacts | undefined => {
  const [, cpuMs, cpus, location, model] = /^effect-ci-machine (\d{1,6}) (\d{1,4}) (\S+) ?(.*)$/m.exec(stdout) ?? []
  if (cpuMs === undefined) return undefined
  return { cpus: Number(cpus), cpuMs: Number(cpuMs), size, from,
    ...(/^[A-Za-z]{2,5}\d{0,3}$/.test(location!) ? { location: location! } : {}),
    ...(/^[\w ()@.+-]{1,64}$/.test(model!) ? { model: model!.trim() } : {}) }
}
