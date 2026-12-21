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
}

/** A fetch whose pack is fixed by what it names: exact commits wanted, nothing it has
 * (no negotiation), done. A run's checks each fetch their commit at depth 1 this way. */
const exactFetch = (body: ArrayBuffer): boolean => {
  const text = new TextDecoder().decode(body)
  return /want [0-9a-f]{40}/.test(text) && /done/.test(text) && !/have |want-ref |command=ls-refs/.test(text)
}

const packKey = async (repository: string, protocol: string | null, body: ArrayBuffer) => {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new Uint8Array([...new TextEncoder().encode(`${repository}\n${protocol ?? ""}\n`), ...new Uint8Array(body)])))
  return `${repository}:${Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join("")}`
}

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
    // The same commit's pack, fetched before for this repository: Artifacts isn't asked again.
    const key = cache && body && !encoding && exactFetch(body) ? await packKey(repository, protocol === "version=2" ? protocol : null, body) : undefined
    const cached = key ? await cache!.take(key).catch(() => undefined) : undefined
    if (cached) return new Response(cached as Uint8Array<ArrayBuffer>, { headers: { "content-type": "application/x-git-upload-pack-result", "cache-control": "no-store" } })
    const release = () => key ? cache!.release(key).catch(() => undefined) : undefined
    const response = await upstream(new Request(`${artifacts?.origin ?? "https://github.com"}${url.pathname}${url.search}`, { method: request.method, headers, ...(body ? { body } : {}), redirect: "manual" }))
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
