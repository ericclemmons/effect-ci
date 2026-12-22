/**
 * What a check read, as a branch stores it: compressed. Paths repeat their folders, so it takes a tenth of
 * the room, and a big check's record fits in one Durable Object value (2 MB). Nothing is left out: every file,
 * every name looked for and not found, and every folder is in it, or there is no record at all.
 */
import { gunzipSync, gzipSync } from "node:zlib"
import type { CheckReads } from "./branch-supersede.ts"

/** A record's text, uncompressed: about 130,000 files, at the 60 characters a path that a big Vite+ project has. */
export const readsLimit = 8 * 1024 * 1024
/** One compressed record. An attempt holds two (its own and its prediction) beside its output, in 2 MB. */
export const packedLimit = 768 * 1024

const textOf = ({ files, dirs }: CheckReads) => JSON.stringify([Object.keys(files), Object.keys(dirs)])

/** Whether a record is too big to keep. */
export const tooManyReads = (reads: CheckReads): boolean => textOf(reads).length > readsLimit

// Both are synchronous: no other call reaches the coordinator between its read and its write.
/** Undefined when it is too big to store. */
export const packReads = (reads: CheckReads): Uint8Array | undefined => {
  const text = textOf(reads)
  if (text.length > readsLimit) return undefined
  const packed = new Uint8Array(gzipSync(text))
  return packed.length > packedLimit ? undefined : packed
}

/** Undefined, as if nothing were known of what the check read, for anything `packReads` didn't write whole. */
export const unpackReads = (packed: unknown): CheckReads | undefined => {
  if (!(packed instanceof Uint8Array)) return undefined
  try {
    const value: unknown = JSON.parse(new TextDecoder().decode(gunzipSync(packed)))
    const paths = (list: unknown): list is ReadonlyArray<string> => Array.isArray(list) && list.every(path => typeof path === "string")
    if (!Array.isArray(value) || value.length !== 2 || !paths(value[0]) || !paths(value[1])) return undefined
    const [files, dirs] = value.map(list => Object.fromEntries((list as ReadonlyArray<string>).map(path => [path, true] as const)))
    return { files: files!, dirs: dirs! }
  } catch { return undefined }
}
