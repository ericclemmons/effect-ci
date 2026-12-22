// A Vite+ remote task cache the host serves (`vp run` with VP_REMOTE_CACHE_URL), over any
// object store: R2 in a deployed host. Only the host's own runs use it, each through the namespaces
// it was granted (taskCacheGrant). The protocol is Vite+'s (vite-plus-remote-cache-cloudflare docs/README.md,
// "Protocol"): keys, values and blobs are opaque, and a hit is only a candidate the client
// checks against its own inputs. The host serves it to its runs at cache.ci (TaskCacheOutbound).

import { sharedDigest } from "@effect-ci/cloudflare/shared-key";

/** The object store: R2's `get`/`put`, reduced to bytes. */
export interface TaskCacheStore {
  /** `until`: nothing stored after that time (milliseconds, the store's own clock). */
  readonly get: (name: string, until?: number) => Promise<Uint8Array | undefined>
  readonly put: (name: string, bytes: Uint8Array) => Promise<void>
}

/** The namespace of one run of `repo` (`run`, its instance): its checks share what they build. */
export const taskCacheNamespace = (repo: string, run: string): string => sharedDigest("task-cache", repo, run);

/** A commit that landed, the merge-queue run that led to it, and when that run had passed every check. */
export interface LandedTaskResults { readonly commit: string; readonly run?: string; readonly closed?: number }

/** The landings `head` is built on, newest first. None when it isn't one of them: the branch was moved
 * by something else than a landing, so nothing says what is still in its history. */
export const landedOn = (landings: ReadonlyArray<LandedTaskResults>, head: string | undefined): ReadonlyArray<LandedTaskResults> => {
  const at = landings.findIndex(({ commit }) => commit === head);
  return at < 0 ? [] : landings.slice(at);
};

/** Where a command reads: a namespace, as it was at `until`. */
export interface TaskCacheRead { readonly namespace: string; readonly until?: number }
/** The namespaces a command may use. Every one writes its own run's. */
export interface TaskCacheGrant { readonly writes: ReadonlyArray<string>; readonly reads: ReadonlyArray<TaskCacheRead> }

/**
 * Which other runs' task results a command of `run` may use, and which runs may use its own.
 *
 * - A merge-queue run's results reach others only once every check of it passed and it led to its
 *   commit's landing (`landings`, the host's own record), as they were when it passed. Another run of
 *   that commit adds nothing to them.
 * - A branch's run writes under its branch, and reads that and the landed commits'.
 * - Any other run (the default branch's, a tag's, an event's), and a command that may act outside its
 *   checkout (`alone`: given a secret or an approval), has its own run's only. An older result would
 *   replay a deploy that a revert must run again.
 *
 * A run's own Container can forge what it stores: a branch fools only itself, and a commit others
 * only once it landed, as its code could anyway.
 */
export const taskCacheGrant = (repo: string, run: string, { ref, queue, main, landings, alone }: {
  readonly ref?: string | undefined; readonly queue?: { readonly base: string } | undefined;
  /** The default branch's ref. */
  readonly main: string | undefined; readonly landings: ReadonlyArray<LandedTaskResults>; readonly alone: boolean }): TaskCacheGrant => {
  const own = taskCacheNamespace(repo, run), read = { namespace: own };
  const branch = !queue && main !== undefined && ref?.startsWith("refs/heads/") && ref !== main ? ref : undefined;
  if (alone || !(queue || branch)) return { writes: [own], reads: [read] };
  // Apart from `own`, which also holds what checks given a secret stored.
  const queued = (run: string) => sharedDigest("task-cache", repo, "queue", run);
  const landed = landings.flatMap(({ run, closed }) => run === undefined || closed === undefined ? [] : [{ namespace: queued(run), until: closed }]);
  if (!branch) return { writes: [own, queued(run)], reads: [read, ...landed] };
  const shared = sharedDigest("task-cache", repo, "branch", branch);
  return { writes: [own, shared], reads: [read, { namespace: shared }, ...landed] };
};

/** A task cache store seen through namespaces. */
export interface NamespacedStore {
  /** What each readable namespace has under `name`, in the order they were granted. */
  readonly all: (name: string) => Promise<ReadonlyArray<Uint8Array>>
  /** The first of them. */
  readonly first: (name: string) => Promise<Uint8Array | undefined>
  /** Writes `name` in each writable namespace, from what that namespace alone had: another's results
   * never move into it. */
  readonly update: (name: string, make: (previous: Uint8Array | undefined) => Uint8Array) => Promise<void>
}
export const namespacedStore = (store: TaskCacheStore, write: string | ReadonlyArray<string> | undefined, reads: ReadonlyArray<string | TaskCacheRead>): NamespacedStore => {
  const at = (namespace: string, name: string) => `ns/${encodeURIComponent(namespace)}/${name}`;
  const writes = write === undefined ? [] : [write].flat(), from = reads.map(read => typeof read === "string" ? { namespace: read } : read);
  const all = async (name: string, from: ReadonlyArray<TaskCacheRead>) => (await Promise.all(from.map(({ namespace, until }) => store.get(at(namespace, name), until)))).filter(bytes => bytes !== undefined);
  return {
    all: name => all(name, from),
    // Those it writes hold the same bytes, up to 64 MB: one of them at a time.
    first: async name => {
      for (const { namespace } of from.filter(({ namespace }) => writes.includes(namespace))) { const bytes = await store.get(at(namespace, name)); if (bytes) return bytes; }
      return (await all(name, from.filter(({ namespace }) => !writes.includes(namespace))))[0];
    },
    update: async (name, make) => {
      for (const namespace of writes) await store.put(at(namespace, name), make(await store.get(at(namespace, name))));
    },
  };
};

/** Entries a key keeps, newest first: the client uses the first whose inputs match. */
const entriesPerKey = 8
/** Entries one answer holds, from every namespace. */
const entriesPerAnswer = 24
const blobLimit = 64 * 1024 * 1024

type Cbor = Uint8Array | string | null | number | ReadonlyArray<Cbor> | { readonly [key: string]: Cbor }

const head = (major: number, length: number): Array<number> =>
  length < 24 ? [major << 5 | length]
    : length < 0x100 ? [major << 5 | 24, length]
    : length < 0x10000 ? [major << 5 | 25, length >> 8, length & 0xff]
    : [major << 5 | 26, length >>> 24, length >> 16 & 0xff, length >> 8 & 0xff, length & 0xff]

/** CBOR for the protocol's shapes: maps with text keys, byte and text strings, arrays, null. */
export const encodeCbor = (value: Cbor): Uint8Array => {
  const out: Array<number> = []
  const write = (item: Cbor): void => {
    if (item === null) out.push(0xf6)
    else if (typeof item === "number") out.push(...head(0, item))
    else if (typeof item === "string") { const bytes = new TextEncoder().encode(item); out.push(...head(3, bytes.length), ...bytes) }
    else if (item instanceof Uint8Array) { out.push(...head(2, item.length)); for (const byte of item) out.push(byte) }
    else if (Array.isArray(item)) { out.push(...head(4, item.length)); for (const element of item) write(element) }
    else {
      const entries = Object.entries(item)
      out.push(...head(5, entries.length))
      for (const [key, element] of entries) { write(key); write(element) }
    }
  }
  write(value)
  return Uint8Array.from(out)
}

export const decodeCbor = (bytes: Uint8Array): Cbor => {
  let at = 0
  const byte = () => { if (at >= bytes.length) throw Error("Truncated CBOR"); return bytes[at++]! }
  const length = (info: number): number => {
    if (info < 24) return info
    if (info === 24) return byte()
    if (info === 25) return byte() << 8 | byte()
    if (info === 26) return (byte() << 24 >>> 0) + (byte() << 16 | byte() << 8 | byte())
    if (info === 27) { let value = 0; for (let index = 0; index < 8; index++) value = value * 256 + byte(); return value }
    throw Error("Unsupported CBOR length")
  }
  const chunks = (major: number, info: number): Uint8Array => {
    if (info !== 31) { const size = length(info); const value = bytes.slice(at, at + size); if (value.length !== size) throw Error("Truncated CBOR"); at += size; return value }
    const parts: Array<Uint8Array> = []
    for (;;) {
      const next = byte()
      if (next === 0xff) break
      if (next >> 5 !== major) throw Error("Invalid CBOR chunk")
      parts.push(chunks(major, next & 31))
    }
    const value = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0))
    let offset = 0
    for (const part of parts) { value.set(part, offset); offset += part.length }
    return value
  }
  const read = (): Cbor => {
    const initial = byte(), major = initial >> 5, info = initial & 31
    switch (major) {
      case 0: return length(info)
      case 2: return chunks(2, info)
      case 3: return new TextDecoder().decode(chunks(3, info))
      case 4: {
        const items: Array<Cbor> = []
        if (info === 31) { while (bytes[at] !== 0xff) items.push(read()); at++ }
        else for (let size = length(info); size > 0; size--) items.push(read())
        return items
      }
      case 5: {
        const map: Record<string, Cbor> = {}
        const entry = () => { const key = read(); if (typeof key !== "string") throw Error("CBOR map keys must be text"); map[key] = read() }
        if (info === 31) { while (bytes[at] !== 0xff) entry(); at++ }
        else for (let size = length(info); size > 0; size--) entry()
        return map
      }
      case 7: if (info === 22) return null
    }
    throw Error("Unsupported CBOR item")
  }
  const value = read()
  if (at !== bytes.length) throw Error("Trailing CBOR")
  return value
}

const hex = async (bytes: Uint8Array) =>
  [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as BufferSource))].map(value => value.toString(16).padStart(2, "0")).join("")
const response = (status: number, body?: Uint8Array | string) => new Response(body as BodyInit | undefined, {
  status, headers: { "content-type": body instanceof Uint8Array ? "application/cbor" : "text/plain; charset=utf-8", "cache-control": "no-store" },
})
const bytesOf = (value: Cbor | undefined, field: string): Uint8Array => {
  if (!(value instanceof Uint8Array)) throw Error(`${field} must be bytes`)
  return value
}

const indexOf = (haystack: Uint8Array, needle: Uint8Array, from: number) => {
  outer: for (let at = from; at <= haystack.length - needle.length; at++) {
    for (let index = 0; index < needle.length; index++) if (haystack[at + index] !== needle[index]) continue outer
    return at
  }
  return -1
}

/** A multipart body's parts by name, as bytes. `Request.formData()` turns a part without a
 * filename (Vite+'s CBOR metadata) into text, which loses its binary content. */
export const multipartParts = (body: Uint8Array, contentType: string): ReadonlyMap<string, Uint8Array> => {
  const boundary = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType)
  if (!boundary) throw Error("multipart boundary missing")
  const delimiter = new TextEncoder().encode(`--${boundary[1] ?? boundary[2]}`)
  const separator = new TextEncoder().encode("\r\n\r\n")
  const parts = new Map<string, Uint8Array>()
  let at = indexOf(body, delimiter, 0)
  while (at >= 0) {
    const start = at + delimiter.length
    if (body[start] === 45 && body[start + 1] === 45) break
    const headersEnd = indexOf(body, separator, start)
    const next = indexOf(body, delimiter, headersEnd)
    if (headersEnd < 0 || next < 0) throw Error("Truncated multipart body")
    const headers = new TextDecoder().decode(body.subarray(start, headersEnd))
    const name = /content-disposition:[^\r\n]*\bname="([^"]*)"/i.exec(headers)?.[1]
    if (name === undefined || parts.has(name)) throw Error("Invalid multipart part")
    parts.set(name, body.slice(headersEnd + separator.length, next - 2))
    at = next
  }
  return parts
}

interface Entry { readonly value: Uint8Array; readonly blob_id: string | null }

/**
 * Serve one Vite+ remote cache request at `path` (`/fetch`, `/blob/<id>`, `/store`). `write`
 * is the host's decision for this caller: only its own trusted runs may store.
 */
export const taskCacheRequest = async (request: Request, path: string, store: NamespacedStore, write: boolean): Promise<Response> => {
  try {
    if (request.method === "POST" && path === "/fetch") {
      const body = decodeCbor(new Uint8Array(await request.arrayBuffer())) as Record<string, Cbor>
      const key = bytesOf(body.key, "key"), secondary = bytesOf(body.secondary_key, "secondary_key")
      const stored = (await store.all(`entries/${await hex(key)}`)).flatMap(bytes => decodeCbor(bytes) as unknown as ReadonlyArray<Entry>)
      if (stored.length) return response(200, encodeCbor({ kind: "exact", entries: stored.slice(0, entriesPerAnswer) as unknown as Cbor }))
      const fallback = await store.first(`secondary/${await hex(secondary)}`)
      return fallback ? response(200, encodeCbor({ kind: "fallback", key: fallback })) : response(404, "Not found")
    }
    const blob = /^\/blob\/([0-9a-f-]{36})$/.exec(path)
    if (request.method === "GET" && blob) {
      const bytes = await store.first(`blob/${blob[1]}`)
      return bytes ? new Response(bytes as BodyInit, { headers: { "content-type": "application/octet-stream", "cache-control": "no-store" } }) : response(404, "Not found")
    }
    if (request.method === "POST" && path === "/store") {
      if (!write) return response(403, "This host stores task results from its own trusted runs only")
      if (Number(request.headers.get("content-length") ?? 0) > blobLimit + 8 * 1024 * 1024) return response(413, "Store too large")
      const parts = multipartParts(new Uint8Array(await request.arrayBuffer()), request.headers.get("content-type") ?? "")
      const metadata = parts.get("metadata")
      if (!metadata) return response(400, "metadata part missing")
      const fields = decodeCbor(metadata) as Record<string, Cbor>
      const key = bytesOf(fields.key, "key"), secondary = bytesOf(fields.secondary_key, "secondary_key"), value = bytesOf(fields.value, "value")
      const part = parts.get("blob")
      let blobId: string | null = null
      if (part) {
        if (part.length > blobLimit) return response(413, "Blob too large")
        blobId = crypto.randomUUID()
        await store.update(`blob/${blobId}`, () => part)
      }
      await store.update(`entries/${await hex(key)}`, previous => encodeCbor([{ value, blob_id: blobId },
        ...(previous ? decodeCbor(previous) as unknown as ReadonlyArray<Entry> : [])].slice(0, entriesPerKey) as unknown as Cbor))
      await store.update(`secondary/${await hex(secondary)}`, () => key)
      return response(200, encodeCbor({ blob_id: blobId }))
    }
    return response(404, "Not found")
  } catch (error) {
    return response(400, error instanceof Error ? error.message : "Invalid request")
  }
}
