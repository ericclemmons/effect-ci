import type { Where } from "./profile.ts"

/** One call of a push, in ms from when the host had the code: before it is PUSH, after it CI. */
export interface PushCall { readonly where: Where; readonly name: string; readonly startMs: number; readonly endMs: number }
export interface PushTimes {
  /** When the code was stored, on the host's clock: what its runs' times count from. */
  readonly stored: number
  readonly calls: ReadonlyArray<PushCall>
}

interface HostCalls { readonly received: number; readonly answered: number; readonly calls: ReadonlyArray<{ readonly where: Where; readonly name: string; readonly start: number; readonly end: number }> }
interface Request { readonly name: string; readonly post: boolean; readonly sent: number; status?: string; answered?: number; host?: HostCalls }

/** `ci push` asks the host for its part with this header (apps/effect-ci/src/timed-calls.ts). */
export const callsHeader = "effect-ci-calls"
export const callsLine = "calls "

const hostCalls = (text: string): HostCalls | undefined => {
  try {
    const { received, answered, calls } = JSON.parse(text) as HostCalls
    return typeof received === "number" && typeof answered === "number" && Array.isArray(calls) ? { received, answered, calls } : undefined
  } catch { return undefined }
}

/** Reads the times of one `git push` from Git's own traces, sent over pipes only this process has. Kept: a
 * request's name and status, a program's name, and when. Never a header's value, an argument or an address. */
export class PushClock {
  readonly #began = Date.now()
  readonly #rows: Array<{ readonly where: Where; readonly name: string; readonly start: number; readonly end: number }> = []
  readonly #requests: Request[] = []
  readonly #children = new Map<string, { readonly name: string; readonly start: number }>()
  #connecting: number | undefined
  #host: HostCalls | undefined

  /** For Git's environment: descriptor 3 gets its HTTP trace, without bodies, and 4 its own events. None when the user traces Git. */
  static environment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv | undefined {
    return Object.keys(env).some(name => /^GIT_(TRACE|CURL_VERBOSE)/.test(name)) ? undefined
      : { ...env, GIT_TRACE_CURL: "3", GIT_TRACE_CURL_NO_DATA: "1", GIT_TRACE_REDACT: "1", GIT_TRACE2_EVENT: "4" }
  }

  http(line: string, at = Date.now()): void {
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

  event(line: string, at = Date.now()): void {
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

  /** Undefined when the host never said it has the code. `before`: an earlier try of the same push. */
  times(before?: PushClock): PushTimes | undefined {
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
