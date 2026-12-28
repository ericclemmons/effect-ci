// A Vite+ remote task cache the host serves (`vp run` with VP_REMOTE_CACHE_URL), over any
// object store: R2 in a deployed host. Only the host's own runs write, each into its own
// branch's namespace (namespacedStore); a run reads its own and the default branch's. The protocol is Vite+'s (vite-plus-remote-cache-cloudflare docs/README.md,
// "Protocol"): keys, values and blobs are opaque, and a hit is only a candidate the client
// checks against its own inputs. Nothing uses it on a host yet: TaskCacheOutbound can serve it at
// cache.ci, but no run gets a VP_REMOTE_CACHE_URL.

import { sharedDigest } from "@effect-ci/cloudflare/shared-key";

/** The object store: R2's `get`/`put`, reduced to bytes. */
export interface TaskCacheStore {
  readonly get: (name: string) => Promise<Uint8Array | undefined>
  readonly put: (name: string, bytes: Uint8Array) => Promise<void>
}

/** The one namespace a run of `repo` reads and writes: its own (`run`, its instance). A task's result
 * never counts in another run: an older one would replay a deploy that a revert must run again. The queue takes
 * passes from other branches' runs because of this (`pushedRunsLike`): sharing results between runs would reopen that. */
export const taskCacheNamespace = (repo: string, run: string): string => sharedDigest("task-cache", repo, run);

/** A task cache store seen through namespaces: reads from the first of `reads` that has the
 * name, writes into `write` only. */
export const namespacedStore = (store: TaskCacheStore, write: string | undefined, reads: ReadonlyArray<string>): TaskCacheStore => {
  const prefix = (namespace: string) => `ns/${encodeURIComponent(namespace)}/`;
  return {
    get: async name => {
      for (const namespace of reads) { const bytes = await store.get(prefix(namespace) + name); if (bytes) return bytes; }
      return undefined;
    },
    put: async (name, bytes) => { if (write !== undefined) await store.put(prefix(write) + name, bytes); },
  };
};

/**
 * One check run's results over those of the run before it (`from`): what @effect-ci/cloudflare's shared-tasks.ts replays and fills.
 * A task keeps several results, so one changed back to what it was replays. `own` is a new, unguessable name, and nobody reads its results before `keep`.
 */
export const taskResults = (store: TaskCacheStore, from: string | undefined, own?: string) => {
  const listOf = async (name: string | undefined): Promise<Readonly<Record<string, string>>> => {
    const bytes = name && await store.get(`results/${name}`);
    return bytes ? JSON.parse(new TextDecoder().decode(bytes)) as Record<string, string> : {};
  };
  let earlier: ReturnType<typeof listOf> | undefined;
  const added: Record<string, string> = {}, blob = (name: string) => name.startsWith("blob/");
  return {
    store: {
      // A blob's name is unguessable, and only an entry says it.
      get: async name => { const at = blob(name) ? name : added[name] ?? (await (earlier ??= listOf(from)))[name]; return at === undefined ? undefined : store.get(at); },
      put: async (name, bytes) => { const at = blob(name) ? name : `${own}/${name}`; await store.put(at, bytes); if (!blob(name)) added[name] = at; },
    } satisfies TaskCacheStore,
    /** Its results are whole: the next run of the check may replay them. */
    keep: async () => { await store.put(`results/${own}`, new TextEncoder().encode(JSON.stringify({ ...await listOf(from), ...added }))); return own!; },
    added: () => Object.keys(added).filter(name => name.startsWith("entries/")).length,
  };
};

/** Entries a key keeps, newest first: the client uses the first whose inputs match. */
const entriesPerKey = 8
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
export const taskCacheRequest = async (request: Request, path: string, store: TaskCacheStore, write: boolean): Promise<Response> => {
  try {
    if (request.method === "POST" && path === "/fetch") {
      const body = decodeCbor(new Uint8Array(await request.arrayBuffer())) as Record<string, Cbor>
      const key = bytesOf(body.key, "key"), secondary = bytesOf(body.secondary_key, "secondary_key")
      const stored = await store.get(`entries/${await hex(key)}`)
      if (stored) return response(200, encodeCbor({ kind: "exact", entries: decodeCbor(stored) as ReadonlyArray<Cbor> }))
      const fallback = await store.get(`secondary/${await hex(secondary)}`)
      return fallback ? response(200, encodeCbor({ kind: "fallback", key: fallback })) : response(404, "Not found")
    }
    const blob = /^\/blob\/([0-9a-f-]{36})$/.exec(path)
    if (request.method === "GET" && blob) {
      const bytes = await store.get(`blob/${blob[1]}`)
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
        await store.put(`blob/${blobId}`, part)
      }
      const name = `entries/${await hex(key)}`
      const previous = await store.get(name)
      const entries = [{ value, blob_id: blobId }, ...(previous ? decodeCbor(previous) as unknown as ReadonlyArray<Entry> : [])].slice(0, entriesPerKey)
      await store.put(name, encodeCbor(entries as unknown as Cbor))
      await store.put(`secondary/${await hex(secondary)}`, key)
      return response(200, encodeCbor({ blob_id: blobId }))
    }
    return response(404, "Not found")
  } catch (error) {
    return response(400, error instanceof Error ? error.message : "Invalid request")
  }
}
