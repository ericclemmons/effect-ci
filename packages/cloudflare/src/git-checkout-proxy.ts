/** Only this host-owned endpoint may exchange the checkout capability for GitHub authentication. */
export const gitCheckoutHost = "github-checkout.ci"

/** Classify known Git failures, never copy raw (potentially secret) diagnostics. */
export function authenticatedGitFailure(operation: "clone" | "fetch", stderr: string): Error {
  const status = /Git checkout upstream failed \(HTTP ([1-5][0-9]{2})\)/.exec(stderr)?.[1] ?? /requested URL returned error: ([45][0-9]{2})/.exec(stderr)?.[1]
  const detail = status ? `HTTP ${status}`
    : /already exists and is not an empty directory/.test(stderr) ? "destination is not empty"
    : /Could not resolve host/.test(stderr) ? "proxy hostname unavailable"
    : /Failed to connect/.test(stderr) ? "proxy connection unavailable"
    : /RPC failed/.test(stderr) ? "Git protocol transfer failed"
    : undefined
  return new Error(`Authenticated git ${operation} failed${detail ? ` (${detail})` : ""}`)
}

export function githubCheckoutRepository(repository: string): string {
  const match = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?$/.exec(repository)
  if (!match || match.slice(1).some((part) => part === "." || part === "..")) throw new Error("Authenticated checkout requires a canonical GitHub repository URL")
  return `${match[1]}/${match[2]}.git`
}

const artifactsRemote = /^https:\/\/([a-f0-9]{32})\.artifacts\.cloudflare\.net\/git\/([a-z0-9][a-z0-9_-]{0,62})\/([A-Za-z0-9][A-Za-z0-9_.-]{0,99}?)\.git$/

/** Canonical Cloudflare Artifacts remote, as returned by the binding and REST API. */
export function artifactsCheckoutRepository(repository: string): { readonly origin: string; readonly path: string } | undefined {
  const match = artifactsRemote.exec(repository)
  if (!match || match[3] === "." || match[3] === "..") return undefined
  return { origin: `https://${match[1]}.artifacts.cloudflare.net`, path: `git/${match[2]}/${match[3]}.git` }
}

/** Proxy path for a supported authenticated remote: GitHub or Artifacts. */
export function checkoutRepositoryPath(repository: string): string {
  return artifactsCheckoutRepository(repository)?.path ?? githubCheckoutRepository(repository)
}

/** Where a pack's bytes live; the host's is SQLite rows (`GitPackStore`). */
export interface PackRows {
  readonly read: () => Uint8Array | undefined
  readonly write: (pack: Uint8Array) => void
}

const sleep = (milliseconds: number) => new Promise<void>(resolve => setTimeout(resolve, milliseconds))

/**
 * One pack, fetched once. The first `take` gets nothing and fetches it (then `put` or
 * `release`); every `take` meanwhile waits for that fetch, at most `wait` ms, then fetches
 * too. The Cache API can't do this: on workers.dev its `put` keeps nothing.
 */
export class PackFill {
  #filling: { readonly done: Promise<void>; readonly finish: () => void } | undefined
  readonly #rows: PackRows
  readonly #wait: number
  constructor(rows: PackRows, wait = 30_000) { this.#rows = rows; this.#wait = wait }

  async take(): Promise<Uint8Array | undefined> {
    const stored = this.#rows.read()
    if (stored) return stored
    if (!this.#filling) {
      let finish!: () => void
      this.#filling = { done: new Promise<void>(resolve => { finish = resolve }), finish: () => finish() }
      return undefined
    }
    await Promise.race([this.#filling.done, sleep(this.#wait)])
    return this.#rows.read()
  }

  put(pack: Uint8Array) {
    this.#rows.write(pack)
    this.release()
  }

  release() {
    this.#filling?.finish()
    this.#filling = undefined
  }
}

/** A run's checkout packs by key (`GitPackStore`): `take` gives the pack, or nothing to the
 * one caller that then fetches it and must `put` it or `release` the key. */
export interface GitPackCache {
  readonly take: (key: string) => Promise<Uint8Array | undefined>
  readonly put: (key: string, pack: Uint8Array) => Promise<void>
  readonly release: (key: string) => Promise<void>
  /** Whether the pack is stored now, without claiming its fill. */
  readonly has?: (key: string) => Promise<boolean>
  /** The repository's pinned base with the commits known to come after it, from one read. */
  readonly base?: (repository: string) => Promise<MainBase | undefined>
  /** A pushed commit found to be `distance` first parents after `base`: its next push needn't go back past it. */
  readonly pushed?: (repository: string, base: string, commit: string, distance: number) => Promise<void>
}

/** Main's pinned base commit, and how many first parents after it each known commit is. A commit's hash covers its
 * parents, so that stays true whatever a branch points to later. Only says what to fetch from, never what a checkout is. */
export interface MainBase {
  readonly commit: string
  readonly after: Readonly<Record<string, number>>
}

const afterBase = (base: MainBase | undefined, commit: string): number | undefined =>
  !base ? undefined : commit === base.commit ? 0 : Object.hasOwn(base.after, commit) ? base.after[commit] : undefined

const pktLines = (bytes: Uint8Array): ReadonlyArray<string> | undefined => {
  const lines: string[] = []
  const text = new TextDecoder()
  for (let at = 0; at < bytes.length;) {
    const head = text.decode(bytes.subarray(at, at + 4))
    if (!/^[0-9a-f]{4}$/.test(head)) return undefined
    const length = Number.parseInt(head, 16)
    if (length < 4) { lines.push(length.toString(16).padStart(4, "0")); at += 4; continue }
    if (at + length > bytes.length) return undefined
    lines.push(text.decode(bytes.subarray(at + 4, at + length)).replace(/\n$/, ""))
    at += length
  }
  return lines
}

/** Request arguments that leave the pack unchanged. `sideband-all` changes the response's
 * framing: it is part of the pack's key. */
const neutral = /^(thin-pack|no-progress|ofs-delta|include-tag|sideband-all)$/

/** An exact fetch: everything that decides its response. The commits wanted; those the asking
 * repository has, and has shallow; depth 1 or not; whether it is done negotiating; and whether
 * every response line is sidebanded. Commits never change, so neither does the response. */
export interface ExactFetch {
  readonly wants: ReadonlyArray<string>
  readonly haves?: ReadonlyArray<string>
  readonly shallows?: ReadonlyArray<string>
  /** Depth 1 (a checkout's first fetch); else no deepening (the commits after a baseline). */
  readonly deepen?: boolean
  /** `done`: no more negotiation. Default: done. */
  readonly done?: boolean
  readonly sidebandAll: boolean
}

const commits = (lines: ReadonlyArray<string>, kind: string) =>
  [...new Set(lines.flatMap(line => new RegExp(`^${kind} ([0-9a-f]{40})$`).exec(line)?.[1] ?? []))].sort()

/** A protocol-v2 fetch whose response is fixed by its arguments alone: wants, haves, shallows,
 * depth 1 or none, done or not, no filter. A run's checks fetch this way: depth 1, or (from a
 * stored baseline) `shallow B`, `want R`, `have B` (git 2.47 and 2.54, one round). */
export const exactFetch = (body: ArrayBuffer): ExactFetch | undefined => {
  const lines = pktLines(new Uint8Array(body))
  const delimiter = lines?.indexOf("0001") ?? -1
  if (!lines || lines[0] !== "command=fetch" || delimiter < 0 || lines.at(-1) !== "0000") return undefined
  if (lines.slice(1, delimiter).some(line => !/^(agent|object-format=sha1|session-id)/.test(line))) return undefined
  const args = lines.slice(delimiter + 1, -1)
  const [wants, haves, shallows] = ["want", "have", "shallow"].map(kind => commits(args, kind)) as [string[], string[], string[]]
  const rest = args.filter(line => !/^(want|have|shallow) [0-9a-f]{40}$/.test(line))
  if (!wants.length || rest.some(line => !neutral.test(line) && line !== "deepen 1" && line !== "done")) return undefined
  return { wants, haves, shallows, deepen: rest.includes("deepen 1"), done: rest.includes("done"), sidebandAll: rest.includes("sideband-all") }
}

const pkt = (line: string) => `${(new TextEncoder().encode(line).length + 4).toString(16).padStart(4, "0")}${line}`

/** The one upstream request for that fetch, whatever the asking Git sent: every Git that
 * asked for it reads the same response (the one in the store). */
export const canonicalFetch = ({ wants, haves = [], shallows = [], deepen = true, done = true, sidebandAll }: ExactFetch): string =>
  `${pkt("command=fetch\n")}${pkt("object-format=sha1\n")}0001${["thin-pack", "no-progress", "ofs-delta", ...(sidebandAll ? ["sideband-all"] : []), ...(deepen ? ["deepen 1"] : []),
    ...shallows.map(shallow => `shallow ${shallow}`), ...wants.map(want => `want ${want}`), ...haves.map(have => `have ${have}`), ...(done ? ["done"] : [])].map(line => pkt(`${line}\n`)).join("")}0000`

/** One key per repository and response, whichever Git asked for it. */
export const gitPackKey = async (repository: string, { wants, haves = [], shallows = [], deepen = true, done = true, sidebandAll }: ExactFetch): Promise<string> => {
  const request = [wants.join(" "), ...(deepen ? ["deepen 1"] : []), ...(sidebandAll ? ["sideband-all"] : []),
    ...(shallows.length ? [`shallow ${shallows.join(" ")}`] : []), ...(haves.length ? [`have ${haves.join(" ")}`] : []), ...(done ? [] : ["negotiating"])].join("\n")
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(request)))
  return `${repository}:${Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join("")}`
}

/** A whole answer's lines as bytes, in order (`""` for a flush, a delimiter and the like); undefined unless it ends with a flush. */
const wholeAnswer = (bytes: Uint8Array): ReadonlyArray<Uint8Array> | undefined => {
  const lines: Uint8Array[] = []
  for (let at = 0, last = -1; ; ) {
    if (at === bytes.length) return last === 0 ? lines : undefined
    const head = new TextDecoder().decode(bytes.subarray(at, at + 4))
    if (!/^[0-9a-f]{4}$/.test(head)) return undefined
    const length = last = Number.parseInt(head, 16)
    if (length === 3 || at + Math.max(length, 4) > bytes.length) return undefined
    lines.push(bytes.subarray(at + 4, at + Math.max(length, 4)))
    at += Math.max(length, 4)
  }
}
const says = (line: Uint8Array) => line.length > 64 ? "" : new TextDecoder().decode(line).replace(/\n$/, "")

/** Whether every check may read this answer from the store: a fetch's holds a whole pack and no error (Git sends its errors as a
 * 200 too), the capabilities are v2's. Anything else goes to the Git that asked, and the next one asks again. */
const worthKeeping = (answer: Uint8Array, kind: "pack" | "capabilities"): boolean => {
  const lines = wholeAnswer(answer)
  if (!lines) return false
  if (kind === "capabilities") return lines.some(line => says(line) === "version 2")
  // With `sideband-all` every line has its band in front; without, only the pack's.
  const packfile = lines.findIndex(line => /^\x01?packfile$/.test(says(line)))
  if (packfile < 0 || lines.some(line => line[0] === 3)) return false
  const data = lines.slice(packfile + 1).find(line => line[0] === 1)
  return data !== undefined && new TextDecoder().decode(data.subarray(1, 5)) === "PACK"
}

/** Protocol v2's advertisement is the server's capabilities, not refs: one per repository. */
export const gitCapabilitiesKey = (repository: string): string => `${repository}:capabilities-v2`

export async function gitCheckoutRequest(
  request: Request,
  repository: string,
  token: string,
  upstream: (request: Request) => Promise<Response> = fetch,
  cache?: GitPackCache,
): Promise<Response> {
  const deny = () => new Response("Git checkout request denied", { status: 403 })
  const url = new URL(request.url)
  const artifacts = artifactsCheckoutRepository(repository)
  const root = `/${artifacts?.path ?? githubCheckoutRepository(repository)}`
  const advertisement = request.method === "GET" && url.pathname === `${root}/info/refs` && url.search === "?service=git-upload-pack"
  const uploadPack = request.method === "POST" && url.pathname === `${root}/git-upload-pack` && url.search === "" && request.headers.get("content-type") === "application/x-git-upload-pack-request"
  if (url.origin !== `http://${gitCheckoutHost}` || (!advertisement && !uploadPack) || request.headers.has("authorization")) return deny()
  const encoding = request.headers.get("content-encoding")
  if (encoding && (!uploadPack || (encoding !== "gzip" && encoding !== "identity"))) return deny()
  try {
    const body = uploadPack ? await request.arrayBuffer() : undefined
    if (body && body.byteLength > 1024 * 1024) return deny()
    // Never copy container headers, cookies, authorization, or redirect policy.
    const headers = new Headers({ authorization: artifacts ? `Bearer ${token}` : `Basic ${btoa(`x-access-token:${token}`)}` })
    if (uploadPack) headers.set("content-type", "application/x-git-upload-pack-request")
    // Git compresses larger negotiation requests. Forward the allowlisted
    // encoding with the raw bytes; stripping it makes GitHub parse gzip as pkt-lines.
    if (encoding) headers.set("content-encoding", encoding)
    const protocol = request.headers.get("git-protocol")
    if (protocol === "version=2") headers.set("git-protocol", protocol)
    // The same commits' pack, fetched before for this repository (the plan's checkout, or a
    // concurrent check's): Artifacts isn't asked again. Neither is it for its v2 capabilities.
    const wants = cache && body && !encoding && protocol === "version=2" ? exactFetch(body) : undefined
    const key = wants ? await gitPackKey(repository, wants) : cache && advertisement && protocol === "version=2" ? gitCapabilitiesKey(repository) : undefined
    const cached = key ? await cache!.take(key).catch(() => undefined) : undefined
    if (cached) return new Response(cached as Uint8Array<ArrayBuffer>, { headers: { "content-type": advertisement ? "application/x-git-upload-pack-advertisement" : "application/x-git-upload-pack-result", "cache-control": "no-store" } })
    const release = () => key ? cache!.release(key).catch(() => undefined) : undefined
    const response = await upstream(new Request(`${artifacts?.origin ?? "https://github.com"}${url.pathname}${url.search}`, { method: request.method, headers, ...(wants ? { body: canonicalFetch(wants) } : body ? { body } : {}), redirect: "manual" }))
      .catch(async error => { await release(); throw error })
    const type = advertisement ? "application/x-git-upload-pack-advertisement" : "application/x-git-upload-pack-result"
    // Error/redirect bodies and headers may reflect credentials. Do not relay them.
    if (response.status !== 200 || response.headers.get("content-type")?.split(";")[0] !== type) {
      await response.body?.cancel()
      await release()
      return new Response("Git checkout upstream failed", { status: 502, headers: { "x-effect-ci-git-failure": response.status === 200 ? "unexpected-content-type" : `upstream-http-${response.status}` } })
    }
    if (key) {
      const pack = await response.arrayBuffer().then(bytes => new Uint8Array(bytes), async error => { await release(); throw error })
      await (worthKeeping(pack, wants ? "pack" : "capabilities") ? cache!.put(key, pack).catch(release) : release())
      return new Response(pack, { headers: { "content-type": type, "cache-control": "no-store" } })
    }
    return new Response(response.body, { headers: { "content-type": type, "cache-control": "no-store" } })
  } catch {
    return new Response("Git checkout upstream failed", { status: 502, headers: { "x-effect-ci-git-failure": "upstream-transport" } })
  }
}

/** Fill the store with what a checkout of `revision` will ask for (the v2 capabilities and the
 * commit's depth-1 pack, or with a `baseline` only the commits after it), as Git would ask through
 * this proxy. The host starts it at push and with the Container, so Artifacts' 1-2 s to first byte
 * and ~5 MB/s overlap the run's start; the checkout's own fetch then waits on this fill
 * (GitPackStore) instead of asking again. */
export async function prefetchCheckout(
  repository: string,
  revision: string,
  token: string,
  cache: GitPackCache,
  upstream: (request: Request) => Promise<Response> = fetch,
  baseline?: string,
): Promise<void> {
  if (!/^[0-9a-f]{40}$/.test(revision) || (baseline && !/^[0-9a-f]{40}$/.test(baseline))) return
  // Stored already (the push-time prefetch): reading it here would pull the 16 MB pack through
  // the one GitPackStore a second time per check (live: 5 checks, fetch 0.6-1.0 s → ~3 s).
  if (cache.has && await cache.has(await checkoutPackKey(repository, revision))) return
  const fetches = baseline ? [true, false].map(sidebandAll => checkoutDelta(revision, baseline, sidebandAll)) : [checkoutFetch(revision)]
  const missing = cache.has ? (await Promise.all(fetches.map(async fetch => await cache.has!(await gitPackKey(repository, fetch)) ? [] : [fetch]))).flat() : fetches
  if (!missing.length) return
  const root = `http://${gitCheckoutHost}/${checkoutRepositoryPath(repository)}`
  const drain = (request: Request) => gitCheckoutRequest(request, repository, token, upstream, cache).then(response => response.arrayBuffer())
  // Until the last one ended, also when another failed: the caller's token goes after this.
  const ended = await Promise.allSettled([
    drain(new Request(`${root}/info/refs?service=git-upload-pack`, { headers: { "git-protocol": "version=2" } })),
    ...missing.map(fetch => drain(new Request(`${root}/git-upload-pack`, {
      method: "POST", headers: { "content-type": "application/x-git-upload-pack-request", "git-protocol": "version=2" },
      body: canonicalFetch(fetch),
    }))),
  ])
  for (const each of ended) if (each.status === "rejected") throw each.reason
}

/** What a checkout's Git asks for: the host's images run a Git that sends `sideband-all` to
 * Artifacts (live: the prefetched plain pack missed, the sidebanded one was asked for). */
const checkoutFetch = (revision: string): ExactFetch => ({ wants: [revision], sidebandAll: true })

/** What a checkout's Git asks for after fetching `baseline` at depth 1 into a ref: the commits
 * after it, in one round (git 2.47, 2.54). Both framings: a delta is small (32-636 KiB). */
const checkoutDelta = (revision: string, baseline: string, sidebandAll: boolean): ExactFetch =>
  ({ wants: [revision], haves: [baseline], shallows: [baseline], deepen: false, done: false, sidebandAll })

/** Where what came after `baseline` is stored, in both framings. */
export const checkoutDeltaKeys = (repository: string, revision: string, baseline: string) =>
  Promise.all([true, false].map(sidebandAll => gitPackKey(repository, checkoutDelta(revision, baseline, sidebandAll))))

/** The depth-1 pack key a checkout of `revision` reads (the form `prefetchCheckout` fills). */
export const checkoutPackKey = (repository: string, revision: string) => gitPackKey(repository, checkoutFetch(revision))

/** The stored commit a checkout of `revision` starts from, when its own depth-1 pack isn't stored: main's base as soon as
 * one of `ancestors` (nearest first) is known to come after it, or the nearest of them that is stored itself. A checkout
 * fetches it from the store and only the commits after it (1.0-1.4 s for 32-636 KiB from Artifacts, against 3.3-4.5 s
 * for the 16 MB pack; a prefetched delta, the store). */
export async function checkoutBaseline(repository: string, revision: string, ancestors: Iterable<string> | AsyncIterable<string>, cache: GitPackCache): Promise<string | undefined> {
  if (!cache.has) return undefined
  const stored = async (commit: string) => await cache.has!(await checkoutPackKey(repository, commit))
  // Without the list (none yet, or its read failed) every parent is asked for.
  const [own, known] = await Promise.all([stored(revision), cache.base?.(repository).catch(() => undefined)])
  if (own) return undefined
  let base = known
  /** Main's base when `commit`, `back` parents before `revision`, is known to come after it. */
  const fromMain = async (commit: string, back: number): Promise<string | undefined> => {
    const distance = afterBase(base, commit)
    if (!base || distance === undefined || distance + back > baselineReach) return undefined
    const found = base.commit
    if (!await stored(found)) { base = undefined; return undefined }
    if (back > 0) await cache.pushed?.(repository, found, revision, distance + back).catch(() => undefined)
    return found
  }
  const remembered = await fromMain(revision, 0)
  if (remembered) return remembered
  // Asked as they are read: each one further back is another read (~86 ms), and the first one that leads to a stored commit is enough.
  let back = 0
  for await (const ancestor of ancestors) {
    const found = await fromMain(ancestor, ++back)
    if (found) return found
    if (await stored(ancestor)) return ancestor
  }
  return undefined
}

/** A commit this many first parents after a stored one or fewer starts from it. */
export const baselineReach = 20

/** Keeping main's base pack (GitPackStore): pin a pack's key past the hour, unpin one, and swap a
 * repository's pinned commit. */
export interface BasePins {
  readonly pin: (key: string) => Promise<void>
  readonly unpin: (key: string) => Promise<void>
  readonly swap: (repository: string, commit: string) => Promise<string | undefined>
  /** The repository's pinned base, if any. */
  readonly current?: (repository: string) => Promise<MainBase | undefined>
  /** Main's new commit, `distance` first parents after the `base` that stays. */
  readonly landed?: (repository: string, base: string, commit: string, distance: number) => Promise<void>
}

/** Main moves fast: a pinned base this many first parents behind the new main or fewer stays. Its
 * delta is small (live, effect-ci: 10 behind 468 KB, 25 behind 1.2 MB, 100 behind 2.2 MB, against
 * a 16 MB base), and checkoutBaseline looks 20 parents back. */
export const baseRefreshAfter = 10

/** Main moved to `revision`: its depth-1 pack becomes the repository's one pinned base (every
 * later push descends from it, so its checks fetch only a delta), and the base it replaces goes.
 * The base is keyed by its commit and read only as Git objects by Git: never a receipt input. */
export async function pinMainBase(repository: string, revision: string, token: string, cache: GitPackCache, pins: BasePins,
  upstream: (request: Request) => Promise<Response> = fetch, ancestors: Iterable<string> | AsyncIterable<string> = []): Promise<"kept" | "pinned" | undefined> {
  if (!/^[0-9a-f]{40}$/.test(revision) || !cache.has) return
  // Debounced: a recent base keeps serving (no 16 MB read per landing); a stale one is replaced,
  // the new pack stored and pinned before the pointer moves, the old one kept a while after.
  const current = await pins.current?.(repository)
  /** How many first parents after the base main is now, when that is `baseRefreshAfter` or fewer. */
  const near = async () => {
    let back = 0, distance = afterBase(current, revision)
    if (distance === undefined) for await (const ancestor of ancestors) {
      const known = afterBase(current, ancestor)
      back++
      if (known !== undefined) { distance = known + back; break }
      if (back === baseRefreshAfter) break
    }
    return distance !== undefined && distance <= baseRefreshAfter ? distance : undefined
  }
  const distance = current && await near()
  if (current && distance !== undefined && await cache.has(await checkoutPackKey(repository, current.commit))) {
    if (distance > 0) await pins.landed?.(repository, current.commit, revision, distance).catch(() => undefined)
    return "kept"
  }
  const key = await checkoutPackKey(repository, revision)
  await prefetchCheckout(repository, revision, token, cache, upstream)
  if (!await cache.has(key)) return undefined
  await pins.pin(key)
  const previous = await pins.swap(repository, revision)
  if (previous && previous !== revision) await pins.unpin(await checkoutPackKey(repository, previous))
  return "pinned"
}
