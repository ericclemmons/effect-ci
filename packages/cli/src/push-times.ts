import type { HostStep } from "@effect-ci/app/run-steps"
import type { Where } from "./profile.ts"

/** One call of a push, in ms from when the host had the code: before it is PUSH, after it CI. */
export interface PushCall { readonly where: Where; readonly name: string; readonly startMs: number; readonly endMs: number }
export interface PushTimes {
  /** When the code was stored, on the host's clock: what its runs' times count from. */
  readonly stored: number
  readonly calls: ReadonlyArray<PushCall>
  /** Git wasn't traced (git-trace.ts): only the host's part is known. */
  readonly hostOnly?: true
}

interface HostCalls { readonly received: number; readonly answered: number; readonly calls: ReadonlyArray<{ readonly where: Where; readonly name: string; readonly start: number; readonly end: number }>
  readonly ended?: number; readonly ran?: PushedChecks["ran"]; readonly notes?: ReadonlyArray<string>; readonly last?: ReadonlyArray<string>; readonly earlier?: string; readonly commit?: string }

/** What the host's runs of a push did (apps/effect-ci/src/run-steps.ts), on its clock. */
export interface PushedChecks {
  readonly stored: number
  readonly ended: number
  readonly ran: { readonly runs: ReadonlyArray<string>; readonly containers: number; readonly steps: ReadonlyArray<HostStep> }
  /** What it said about the push itself. */
  readonly notes?: ReadonlyArray<string>
  /** Its run waits for a person: how to go on. */
  readonly last?: ReadonlyArray<string>
  /** The earlier run that answered the push: nothing ran. */
  readonly earlier?: string
  /** Its commit, when only the commit id changed since. */
  readonly commit?: string
}
interface Request { readonly name: string; readonly post: boolean; readonly sent: number; status?: string; answered?: number; host?: HostCalls }

/** `ci push` asks the host for its part with this header (apps/effect-ci/src/timed-calls.ts). */
export const callsHeader = "effect-ci-calls"
export const callsLine = "calls "

const hostCalls = (text: string): HostCalls | undefined => {
  try {
    const said = JSON.parse(text) as HostCalls
    return typeof said.received === "number" && typeof said.answered === "number" && Array.isArray(said.calls) ? said : undefined
  } catch { return undefined }
}

/** Reads the times of one `git push` from Git's own traces, sent over a pipe only this process reads. Kept: a
 * request's name and status, a program's name, and when. Never a header's value, an argument or an address. */
export class PushClock {
  readonly #began = Date.now()
  readonly #rows: Array<{ readonly where: Where; readonly name: string; readonly start: number; readonly end: number }> = []
  readonly #requests: Request[] = []
  readonly #children = new Map<string, { readonly name: string; readonly start: number }>()
  #connecting: number | undefined
  #traced = false
  #host: HostCalls | undefined

  /** A line of either of Git's traces (git-trace.ts): its events are JSON. */
  line(line: string, at = Date.now()): void {
    this.#traced = true
    if (line.startsWith("{")) this.#event(line, at)
    else this.#http(line, at)
  }

  #http(line: string, at: number): void {
    const [, kind, text = ""] = /(== Info|=> Send header|<= Recv header): ?(.*)$/.exec(line) ?? []
    if (kind === "== Info" && this.#connecting === undefined && !this.#requests.length) this.#connecting = at
    const [, method, target] = kind === "=> Send header" && /^(GET|POST) \S*\/(info\/refs|git-receive-pack)\b/.exec(text) || []
    if (method) {
      if (!this.#requests.length) {
        this.#rows.push({ where: "mac", name: "git push: start", start: this.#began, end: this.#connecting ?? at })
        if (this.#connecting !== undefined) this.#rows.push({ where: "network", name: "connect", start: this.#connecting, end: at })
      }
      this.#requests.push({ name: `${method} ${target}`, post: method === "POST", sent: at })
    }
    const request = this.#requests.at(-1)
    if (kind !== "<= Recv header" || !request) return
    const status = /^HTTP\/\S+ ([2-5]\d\d)\b/.exec(text)?.[1]
    if (status && request.answered === undefined) { request.status = status; request.answered = at }
    const [, name, value] = /^([\w-]+): (.*?)\s*$/.exec(text) ?? []
    if (name?.toLowerCase() === callsHeader) { const host = hostCalls(value!); if (host) request.host = host }
  }

  #event(line: string, at: number): void {
    let event: { readonly event?: string; readonly sid?: string; readonly child_id?: number; readonly child_class?: string; readonly hook_name?: string; readonly argv?: ReadonlyArray<string> }
    try { event = JSON.parse(line) as typeof event } catch { return }
    const id = `${event.sid} ${event.child_id}`
    if (event.event === "child_start") {
      const argv = event.argv ?? []
      // Each name is ours or Git's own: what else an argument holds stays out.
      const [, helper] = argv.length === 1 && / (get|store|erase)$/.exec(argv[0]!) || []
      const name = helper ? `credential helper: ${/\bgit-credential['"]? \w+$/.test(argv[0]!) ? "ci git-credential " : ""}${helper}`
        : event.child_class === "hook" ? `hook: ${/^[\w-]+$/.exec(event.hook_name ?? "")?.[0] ?? "a hook"}`
        : argv.includes("pack-objects") ? "git pack-objects" : undefined
      if (name) this.#children.set(id, { name, start: at })
    }
    const child = event.event === "child_exit" ? this.#children.get(id) : undefined
    if (child) { this.#children.delete(id); this.#rows.push({ where: "mac", ...child, end: at }) }
  }

  /** The host's line about the push itself. */
  host(text: string): void { this.#host = hostCalls(text) }

  /** Undefined from a host that is older than this. */
  checks(): PushedChecks | undefined {
    const { answered, ended, ran, notes, last, earlier, commit } = this.#host ?? {}
    return answered !== undefined && ended !== undefined && Array.isArray(ran?.steps) ? { stored: answered, ended, ran, ...(notes ? { notes } : {}), ...(last ? { last } : {}), ...(earlier ? { earlier } : {}), ...(commit ? { commit } : {}) } : undefined
  }

  /** Undefined when the host never said it has the code. `before`: an earlier try of the same push. */
  times(before?: PushClock): PushTimes | undefined {
    if (!this.#traced && this.#host) {
      const { answered, calls } = this.#host
      return { stored: answered, hostOnly: true, calls: calls.map(({ where, name, start, end }) => ({ where, name, startMs: start - answered, endMs: end - answered })) }
    }
    const post = this.#requests.filter(request => request.post && request.status === "200").at(-1), host = this.#host
    if (!post?.answered || !host) return undefined
    const zero = post.answered, later = zero - host.answered
    post.host = host
    const clocks = before ? [before, this] : [this]
    const rows = clocks.flatMap(clock => [...clock.#rows, ...clock.#requests.flatMap(({ name, status, sent, answered, host }) => {
      if (answered === undefined) return []
      const row = { where: "network" as const, name: `${name} → ${status}` }
      if (!host) return [{ ...row, start: sent, end: answered }]
      // Its way there and back is the network's, and the host said what it did in between.
      const within = (at: number) => Math.min(answered, Math.max(sent, at + later))
      return [{ ...row, start: sent, end: within(host.received) }, { ...row, start: within(host.answered), end: answered },
        ...host.calls.filter(call => call.start < host.answered).map(call => ({ where: call.where, name: call.name, start: within(call.start), end: within(call.end) }))]
    })])
    // A call that began before the code was stored and went on after it belongs to CI from there.
    for (const { where, name, start, end } of host.calls) if (end > host.answered) rows.push({ where, name, start: Math.max(start, host.answered) + later, end: end + later })
    return { stored: host.answered, calls: rows.filter(row => row.end >= row.start).map(({ where, name, start, end }) => ({ where, name, startMs: start - zero, endMs: end - zero }))
      .sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs) }
  }
}
