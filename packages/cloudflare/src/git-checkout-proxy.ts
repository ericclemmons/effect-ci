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
}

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

/** Request arguments that leave a depth-1 pack of the wanted commits unchanged.
 * `sideband-all` changes the response's framing: it is part of the pack's key. */
const neutral = /^(thin-pack|no-progress|ofs-delta|include-tag|sideband-all|deepen 1|done)$/

/** An exact fetch: the commits wanted, and whether every response line is sidebanded. */
export interface ExactFetch {
  readonly wants: ReadonlyArray<string>
  readonly sidebandAll: boolean
}

/** A protocol-v2 fetch whose pack is fixed by the commits it wants alone: depth 1,
 * nothing it has or already has shallow, no filter, done. A run's checks fetch this way. */
export const exactFetch = (body: ArrayBuffer): ExactFetch | undefined => {
  const lines = pktLines(new Uint8Array(body))
  const delimiter = lines?.indexOf("0001") ?? -1
  if (!lines || lines[0] !== "command=fetch" || delimiter < 0 || lines.at(-1) !== "0000") return undefined
  if (lines.slice(1, delimiter).some(line => !/^(agent|object-format=sha1|session-id)/.test(line))) return undefined
  const args = lines.slice(delimiter + 1, -1)
  const wants = args.flatMap(line => /^want ([0-9a-f]{40})$/.exec(line)?.[1] ?? [])
  const rest = args.filter(line => !line.startsWith("want "))
  if (!wants.length || wants.length + rest.length !== args.length || !rest.includes("deepen 1") || !rest.includes("done") || rest.some(line => !neutral.test(line))) return undefined
  return { wants: [...new Set(wants)].sort(), sidebandAll: rest.includes("sideband-all") }
}

const pkt = (line: string) => `${(new TextEncoder().encode(line).length + 4).toString(16).padStart(4, "0")}${line}`

/** The one upstream request for those commits, whatever the asking Git sent: every Git that
 * asked for them reads the same pack (the one in the store). */
export const canonicalFetch = ({ wants, sidebandAll }: ExactFetch): string =>
  `${pkt("command=fetch\n")}${pkt("object-format=sha1\n")}0001${["thin-pack", "no-progress", "ofs-delta", ...(sidebandAll ? ["sideband-all"] : []), "deepen 1", ...wants.map(want => `want ${want}`), "done"].map(line => pkt(`${line}\n`)).join("")}0000`

/** One key per repository and pack, whichever Git asked for it. */
export const gitPackKey = async (repository: string, { wants, sidebandAll }: ExactFetch): Promise<string> => {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${wants.join(" ")}\ndeepen 1${sidebandAll ? "\nsideband-all" : ""}`)))
  return `${repository}:${Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join("")}`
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
      await cache!.put(key, pack).catch(release)
      return new Response(pack, { headers: { "content-type": type, "cache-control": "no-store" } })
    }
    return new Response(response.body, { headers: { "content-type": type, "cache-control": "no-store" } })
  } catch {
    return new Response("Git checkout upstream failed", { status: 502, headers: { "x-effect-ci-git-failure": "upstream-transport" } })
  }
}

/** Fill the store with what a checkout of `revision` will ask for (the v2 capabilities and the
 * commit's depth-1 pack), as Git would ask through this proxy. The host starts it with the
 * Container, so Artifacts' 1-2 s to first byte and ~5 MB/s overlap the Container's start; the
 * checkout's own fetch then waits on this fill (GitPackStore) instead of asking again. */
export async function prefetchCheckout(
  repository: string,
  revision: string,
  token: string,
  cache: GitPackCache,
  upstream: (request: Request) => Promise<Response> = fetch,
): Promise<void> {
  if (!/^[0-9a-f]{40}$/.test(revision)) return
  // Stored already (the push-time prefetch): reading it here would pull the 16 MB pack through
  // the one GitPackStore a second time per check (live: 5 checks, fetch 0.6-1.0 s → ~3 s).
  if (cache.has && await cache.has(await checkoutPackKey(repository, revision))) return
  const root = `http://${gitCheckoutHost}/${checkoutRepositoryPath(repository)}`
  const drain = (request: Request) => gitCheckoutRequest(request, repository, token, upstream, cache).then(response => response.arrayBuffer())
  await Promise.all([
    drain(new Request(`${root}/info/refs?service=git-upload-pack`, { headers: { "git-protocol": "version=2" } })),
    drain(new Request(`${root}/git-upload-pack`, {
      method: "POST", headers: { "content-type": "application/x-git-upload-pack-request", "git-protocol": "version=2" },
      body: canonicalFetch(checkoutFetch(revision)),
    })),
  ])
}

/** What a checkout's Git asks for: the host's images run a Git that sends `sideband-all` to
 * Artifacts (live: the prefetched plain pack missed, the sidebanded one was asked for). */
const checkoutFetch = (revision: string): ExactFetch => ({ wants: [revision], sidebandAll: true })

/** The depth-1 pack key a checkout of `revision` reads (the form `prefetchCheckout` fills). */
export const checkoutPackKey = (repository: string, revision: string) => gitPackKey(repository, checkoutFetch(revision))

/** The nearest of `ancestors` (nearest first) whose depth-1 pack is stored, when `revision`'s own
 * isn't: a checkout fetches it from the store and only the commits after it from upstream
 * (1.0-1.4 s for 32-636 KiB, against 3.3-4.5 s for the 16 MB pack). */
export async function checkoutBaseline(repository: string, revision: string, ancestors: ReadonlyArray<string>, cache: GitPackCache): Promise<string | undefined> {
  if (!cache.has || await cache.has(await checkoutPackKey(repository, revision))) return undefined
  const stored = await Promise.all(ancestors.map(async ancestor => cache.has!(await checkoutPackKey(repository, ancestor))))
  return ancestors[stored.indexOf(true)]
}
