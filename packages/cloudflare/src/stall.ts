/**
 * Stall detection for launched commands (check-launch.ts). A command that is slower than usual but
 * working keeps running. One past its usual time that does nothing (no output, CPU or I/O) is
 * stopped and reported with what its processes were doing. One whose Container or process is gone
 * is lost at once, so its run launches it again.
 *
 * Time decides nothing else: it is no part of a receipt, and never decides what is reused.
 */
import { checkOutcome, type CheckOutcome } from "./check-launch.ts"

/** One passing run of a command: `ms` its process ran, `wall` from its launch to its result. */
export interface StepTime { readonly ms: number; readonly wall: number }
/** How many of a command's last passing runs its usual time comes from. */
export const keptStepTimes = 10

const second = 1000
/** A command that never passed here has no usual time: how long it may be silent first. */
export const unknownOverdueMs = 10 * 60 * second
const leastOverdueMs = 20 * second
/** Liveness is compared over this window; two idle ones in a row are a stall. */
const windowMs = 30 * second
const idleWindows = 2
/** In doubt (its process is gone, but no result came back): look again this soon. */
const recheckMs = 5 * second
/** How long an exec that only reads /proc may take. */
const probeMs = 45 * second

const median = (values: ReadonlyArray<number>) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]

/** A command's usual time from launch to result, or undefined when it never passed here. */
export const usualWall = (times: ReadonlyArray<StepTime>): number | undefined => median(times.map(time => time.wall))
/** A run this much slower than usual is worth a line. */
export const slowAfter = (usual: number): number => Math.max(usual * 1.5, usual + 10 * second)
/** When a command with these past runs is overdue: past its longest one, half again. */
export const overdueAfter = (times: ReadonlyArray<StepTime>): number =>
  times.length ? Math.max(leastOverdueMs, 1.5 * Math.max(...times.map(time => time.ms))) : unknownOverdueMs

export const seconds = (ms: number): string => {
  const total = Math.max(0, Math.round(ms / second))
  return total < 60 ? `${total} s` : `${Math.floor(total / 60)}m${total % 60 ? `${total % 60}s` : ""}`
}

/** What every process in the Container did so far. */
export interface Sample { readonly cpu: number; readonly io: number; readonly net: number; readonly out: number }

/** Whether anything worked between two samples: any output, 5% of a core, 1 MB
 * of I/O or 64 KB of network (looking costs some of each). A total that shrank lost a process,
 * which is progress too. */
export const progressed = (before: Sample, after: Sample, elapsedMs: number): boolean => {
  const [cpu, io, net, out] = [after.cpu - before.cpu, after.io - before.io, after.net - before.net, after.out - before.out]
  return out !== 0 || cpu < 0 || io < 0 || net < 0 || cpu / 100 * second >= elapsedMs * 0.05 || io >= 1024 * 1024 || net >= 64 * 1024
}

// Plain /bin/sh and /proc: an image may have no ps, awk or node. `$1` is the capture's directory
// (captured-command.ts): `pid` holds its shell, whose first children filter the command's output.
/** cpu (ticks), io and net (bytes), out (bytes), then "alive"/"dead" and "result"/"pending". */
const sampleScript = `d=$1; capture=$(cat "$d/pid" 2>/dev/null); filters=" $(cat "$d/filters" 2>/dev/null) "; cpu=0; io=0; net=0; out=0
for p in /proc/[0-9]*; do
  pid=\${p#/proc/}; [ "$pid" = "$$" ] && continue
  { read -r line <"$p/stat"; } 2>/dev/null || continue
  set -- \${line##*) }; [ "$2" = "$$" ] && continue
  cpu=$((cpu + \${12} + \${13} + \${14} + \${15}))
  r=0; w=0
  while read -r name value; do case $name in rchar:) r=$value;; wchar:) w=$value;; esac; done 2>/dev/null <"$p/io" || :
  io=$((io + r + w))
  case $filters in *" $pid "*|*" $2 "*) out=$((out + r));; esac
done
while read -r name rest; do case $name in lo:*|*:*) [ "\${name%%:*}" = lo ] && continue
  set -- \${name#*:} $rest; net=$((net + $1 + $9));; esac; done 2>/dev/null </proc/net/dev
if [ -n "$capture" ] && [ -d "/proc/$capture" ]; then alive=alive; else alive=dead; fi
if [ -f "$d/result" ]; then result=result; else result=pending; fi
echo "$cpu $io $net $out $alive $result"`

/** Every process: what it is, what it waits on, its memory. Then the VM's memory, then the last output.
 * Never an environment. */
const diagnoseScript = `printf 'C\\t%s\\t%s\\n' "$(cat "$1/pid" 2>/dev/null)" "$(cat "$1/filters" 2>/dev/null)"
for p in /proc/[0-9]*; do
  pid=\${p#/proc/}; [ "$pid" = "$$" ] && continue
  { read -r line <"$p/stat"; } 2>/dev/null || continue
  name=\${line#*(}; name=\${name%)*}
  set -- "$1" \${line##*) }; [ "$3" = "$$" ] && continue
  [ "$3" = 2 ] || [ "$pid" = 2 ] && continue
  command=$(head -c 65536 "$p/cmdline" 2>/dev/null | tr '\\000\\n\\t' ' \\001\\002')
  printf 'P\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\n' "$pid" "$3" "$2" "$((\${13} + \${14}))" "$((\${23} * 4))" "$(cat "$p/wchan" 2>/dev/null)" "$name" "$command"
done
while read -r name value unit; do case $name in MemTotal:|MemAvailable:) printf 'M\\t%s\\t%s\\n' "$name" "$value";; esac; done </proc/meminfo
echo O
{ tail -c 4096 "$1/stdout"; tail -c 4096 "$1/stderr"; } 2>/dev/null`

/** Ends the command, not its capture, which then records what it printed. Exits 3 when it had
 * already finished, 1 when no result followed. Parents first: none of them goes on to its next command. */
const stopScript = `d=$1; [ -f "$d/result" ] && exit 3
capture=$(cat "$d/pid") || exit 1; filters=" $(cat "$d/filters") "
tree() { for p in /proc/[0-9]*; do pid=\${p#/proc/}
    { read -r line <"$p/stat"; } 2>/dev/null || continue
    set -- \${line##*) }; echo "$pid $2"; done; }
all=$(tree); set -- "$capture"; list=
while [ $# -gt 0 ]; do parent=$1; shift
  while read -r pid ppid; do
    [ "$ppid" = "$parent" ] || continue
    case $filters in *" $pid "*) continue;; esac
    list="$list $pid"; set -- "$@" "$pid"
  done <<END
$all
END
done
for pid in $list; do kill -9 "$pid" 2>/dev/null; done
# What it left in the background still holds its output open.
for pass in 1 2 3; do
  [ -f "$d/result" ] && exit 0
  sleep 1
  for fd in /proc/[0-9]*/fd/*; do
    case $(readlink "$fd" 2>/dev/null) in "$d/out-pipe"|"$d/err-pipe") ;; *) continue;; esac
    pid=\${fd#/proc/}; pid=\${pid%%/*}; { read -r line <"/proc/$pid/stat"; } 2>/dev/null || continue
    set -- \${line##*) }
    [ "$pid" = "$capture" ] && continue
    case $filters in *" $pid "*|*" $2 "*) continue;; esac
    kill -9 "$pid" 2>/dev/null
  done
done
i=0; while [ ! -f "$d/result" ]; do [ $i -ge 10 ] && exit 1; i=$((i + 1)); sleep 1; done`
export const stallScripts = { sample: sampleScript, diagnose: diagnoseScript, stop: stopScript }

export interface SampledCommand extends Sample { readonly alive: boolean; readonly result: boolean }
export const parseSample = (text: string): SampledCommand | undefined => {
  const match = text.trim().match(/^(-?\d+) (-?\d+) (-?\d+) (-?\d+) (alive|dead) (result|pending)$/)
  return match ? { cpu: Number(match[1]), io: Number(match[2]), net: Number(match[3]), out: Number(match[4]),
    alive: match[5] === "alive", result: match[6] === "result" } : undefined
}

const states: Record<string, string> = { R: "running", S: "sleeping", D: "waiting on disk", T: "stopped", Z: "zombie" }
const shownProcesses = 20
/** The diagnosis a person reads: memory, then the process tree. Command lines are redacted as the
 * step's output is; without its values (`redact` undefined, an earlier incarnation held them), names only. */
export const describeStall = (text: string, redact: ((text: string) => string) | undefined): { readonly lines: ReadonlyArray<string>; readonly output: string } => {
  const split = text.indexOf("\nO\n")
  const head = split < 0 ? text : text.slice(0, split), output = split < 0 ? "" : text.slice(split + 3)
  const processes: Array<{ pid: string; parent: string; text: string }> = []
  const memory: Record<string, number> = {}
  // The capture's own shell and output filters: the host's, not the command's.
  let capture = "", filters: ReadonlyArray<string> = []
  for (const line of head.split("\n")) {
    const [kind, ...fields] = line.split("\t")
    if (kind === "C") { capture = fields[0]!; filters = fields[1]?.split(" ") ?? [] }
    if (kind === "M") memory[fields[0]!] = Number(fields[1])
    if (kind !== "P" || fields.length < 8) continue
    const [pid, parent, state, ticks, rss, wchan, name, command = ""] = fields as [string, string, string, string, string, string, string, string]
    // A command line read up to its limit may end inside a secret, which redaction would miss.
    const shown = redact && command.trim() && command.length < 65_000 ? redact(command.trim().replaceAll("\x01", "\n").replaceAll("\x02", "\t")).replace(/\s+/g, " ") : name
    processes.push({ pid, parent, text: `${shown.length > 160 ? `${shown.slice(0, 160)}…` : shown} · ${states[state] ?? state}${
      wchan && wchan !== "0" ? ` in ${wchan}` : ""}, ${(Number(ticks) / 100).toFixed(1)} s CPU, ${Math.round(Number(rss) / 1024)} MB` })
  }
  const lines: string[] = []
  const known = new Set(processes.map(process => process.pid))
  const walk = (parent: string | undefined, depth: number) => {
    for (const process of processes) if (parent === undefined ? !known.has(process.parent) : process.parent === parent) {
      if (filters.includes(process.pid)) continue
      if (process.pid === capture) { walk(process.pid, depth); continue }
      lines.push(`  ${"  ".repeat(Math.min(depth, 8))}${process.pid} ${process.text}`)
      walk(process.pid, depth + 1)
    }
  }
  walk(undefined, 0)
  const gib = (kb: number | undefined) => kb === undefined ? "?" : (kb / 1024 / 1024).toFixed(1)
  return { output, lines: [`Memory: ${gib(memory["MemAvailable:"])} GiB free of ${gib(memory["MemTotal:"])} GiB`, "Processes:",
    ...lines.slice(0, shownProcesses), ...(lines.length > shownProcesses ? [`  … ${lines.length - shownProcesses} more`] : [])] }
}

/** The exit code of a command this host stopped as stalled (as `timeout` has it). Never 137, which
 * says memory; and an exit code is a result, so its run never launches it again. */
export const stalledExitCode = 124

interface Process { output(): Promise<{ readonly exitCode: number; readonly stdout: ArrayBuffer }> }
interface StallContainer { readonly running: boolean; exec(argv: string[]): Promise<Process>; monitor?(): Promise<void> }

/** A watched command, kept beside its launch: a next incarnation of the Object goes on with it. */
interface Watch {
  readonly stepId: string
  readonly directory: string
  readonly started: number
  readonly overdue: number
  readonly usual?: number
  /** When to look next, and what the last look saw. */
  readonly due: number
  readonly sample?: Sample & { readonly at: number }
  readonly idle: number
  /** Its process was gone, or its result there, at the last look. */
  readonly doubt?: true
  /** Being stopped as stalled: its report. */
  readonly stalled?: { readonly report: string; readonly output: string }
}
interface Active { readonly redact?: ((text: string) => string) | undefined; readonly end: (how: "lost" | "finished") => void }

interface StallOptions {
  readonly storage: DurableObjectStorage
  readonly container: () => StallContainer
  /** The host's own secret values: the last output is scrubbed of them. */
  readonly secrets: () => ReadonlyArray<string>
  readonly interrupt: (reason: string) => Promise<void>
  readonly now?: () => number
}

const decoder = new TextDecoder()
const prefix = "check-watch:"

/** Watches this Object's launched commands. It looks only from the Object's alarm, never in a loop:
 * not at all before a command nears its deadline, then once per window. */
export class StallWatch {
  private readonly options: StallOptions
  private readonly active = new Map<string, Active>()

  constructor(options: StallOptions) { this.options = options }

  private now() { return this.options.now?.() ?? Date.now() }

  private async arm(at: number) {
    const armed = await this.options.storage.getAlarm()
    if (armed === null || armed > at) await this.options.storage.setAlarm(at)
  }

  /** Watches a command that starts now. The promise settles when its Container or process is gone
   * ("lost"), or when its result is there but its exec never returned ("finished"). */
  begin(key: string, command: { readonly stepId: string; readonly directory: string
    readonly redact?: (text: string) => string; readonly times: () => Promise<ReadonlyArray<StepTime>> }): Promise<"lost" | "finished"> {
    const started = this.now()
    const ended = this.resume(key, command.redact)
    const active = this.active.get(key)
    void (async () => {
      const times = await command.times().catch(() => [])
      const overdue = started + overdueAfter(times), usual = usualWall(times)
      if (this.active.get(key) !== active) return
      // Two idle windows end at the deadline at the earliest.
      const due = Math.max(started + leastOverdueMs, overdue - idleWindows * windowMs)
      await this.options.storage.put(prefix + key, { stepId: command.stepId, directory: command.directory, started, overdue,
        ...(usual === undefined ? {} : { usual }), due, idle: 0 } satisfies Watch)
      // It ended meanwhile, and `settle` found nothing to delete.
      if (this.active.get(key) !== active) await this.options.storage.delete(prefix + key)
      else await this.arm(due)
    })().catch(error => console.warn("[stall] not watched", String(error)))
    return ended
  }

  /** Goes on watching a command an earlier incarnation began. */
  resume(key: string, redact?: (text: string) => string): Promise<"lost" | "finished"> {
    let resolve!: (how: "lost" | "finished") => void
    const promise = new Promise<"lost" | "finished">(settle => { resolve = settle })
    this.active.set(key, { redact, end: resolve })
    const container = this.options.container()
    // The Container's own exit, pushed: its exec can hang for minutes after it.
    const exited = () => { if (!container.running) resolve("lost") }
    container.monitor?.().then(exited, exited)
    return promise
  }

  /** The Object's alarm: every watched command that is due. */
  async check(): Promise<void> {
    for (const [key, active] of [...this.active]) {
      if (!this.options.container().running) { active.end("lost"); continue }
      const watch = await this.options.storage.get<Watch>(prefix + key)
      if (!watch) continue
      if (watch.due > this.now()) { await this.arm(watch.due); continue }
      const next = await this.look(key, watch, active).catch(error => {
        console.warn("[stall] could not look", { stepId: watch.stepId, error: String(error).slice(0, 200) })
        return { ...watch, due: this.now() + windowMs }
      })
      if (!next || this.active.get(key) !== active) continue
      await this.options.storage.put(prefix + key, next)
      await this.arm(next.due)
    }
  }

  private async exec(script: string, directory: string) {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([
        this.options.container().exec(["/bin/sh", "-c", script, "sh", directory]).then(process => process.output()),
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(Error("The Container did not answer")), probeMs) }),
      ])
    } finally { clearTimeout(timer) }
  }

  private async look(key: string, watch: Watch, active: Active): Promise<Watch | undefined> {
    const output = await this.exec(sampleScript, watch.directory)
    const seen = parseSample(decoder.decode(output.stdout)), at = this.now()
    if (!seen) throw Error(`Unreadable sample (exit ${output.exitCode})`)
    if (seen.result || !seen.alive) {
      if (watch.doubt) { active.end(seen.result ? "finished" : "lost"); return undefined }
      return { ...watch, doubt: true, due: at + recheckMs }
    }
    const { doubt: _, ...sure } = watch
    const { cpu, io, net, out } = seen
    const idle = !watch.sample || progressed(watch.sample, seen, at - watch.sample.at) ? 0 : watch.idle + 1
    const next: Watch = { ...sure, idle, sample: { cpu, io, net, out, at }, due: at + windowMs }
    if (idle < idleWindows || at < watch.overdue) return next
    return this.stop(key, next, active)
  }

  private async stop(key: string, watch: Watch, active: Active): Promise<Watch | undefined> {
    const secrets = this.options.secrets().filter(value => value.length >= 4)
    const redact = active.redact ?? ((text: string) => secrets.reduce((result, value) => result.replaceAll(value, "[REDACTED]"), text))
    const { lines, output } = await this.exec(diagnoseScript, watch.directory)
      .then(result => describeStall(decoder.decode(result.stdout), active.redact),
        () => ({ lines: ["Its Container did not answer: no diagnosis."], output: "" }))
    const report = [`effect-ci: ${watch.stepId} stalled: no output, CPU or I/O for ${seconds(watch.idle * windowMs)}. Stopped after ${
      seconds(this.now() - watch.started)}${watch.usual === undefined ? "" : ` (usually ${seconds(watch.usual)})`}.`, ...lines].join("\n")
    if (this.active.get(key) !== active) return undefined
    // Stored first: whatever its exec then returns, and in whichever incarnation, it stalled. The
    // output's first line may be cut inside a secret.
    const stalled: Watch = { ...watch, stalled: { report, output: redact(output).split("\n").slice(1).join("\n") } }
    await this.options.storage.put(prefix + key, stalled)
    console.warn("[stall] stopping", { stepId: watch.stepId, afterMs: this.now() - watch.started, usualMs: watch.usual })
    const stopped = await this.exec(stopScript, watch.directory).catch(() => undefined)
    // It finished just before: that is its result.
    if (stopped?.exitCode === 3) { const { stalled: _, ...finished } = stalled; return finished }
    if (stopped?.exitCode !== 0) {
      await this.options.interrupt("Stalled").catch(() => undefined)
      active.end("lost")
    }
    // Its exec returns now; the next look ends it if not.
    return stalled
  }

  /** Ends a command's watch: its outcome, a stall reported as one, and how long it ran. */
  async settle(key: string, outcome: CheckOutcome): Promise<{ readonly outcome: CheckOutcome; readonly ms?: number }> {
    this.active.delete(key)
    const watch = await this.options.storage.get<Watch>(prefix + key)
    if (!watch) return { outcome }
    await this.options.storage.delete(prefix + key)
    if (!watch.stalled) return { outcome, ms: this.now() - watch.started }
    const { report, output } = watch.stalled
    const { stdout, stderr } = "error" in outcome ? { stdout: output, stderr: "" } : outcome
    return { outcome: checkOutcome({ exitCode: stalledExitCode, stderr, stdout: `${stdout}${!stdout || stdout.endsWith("\n") ? "" : "\n"}${report}\n` }) }
  }
}
