/**
 * What a check read, as it is kept and sent: compressed. Paths repeat their folders, so it takes a tenth of the
 * room: a big check's record fits in one Durable Object value (2 MB), and eight checks that end together don't
 * fill an isolate. Nothing is left out: every file, every name looked for and not found and every folder is in
 * it, or there is no record at all.
 */
import * as Supersede from "@effect-ci/ci/supersede"
import { unreadableName } from "@effect-ci/ci/trace"
import { gunzipSync, gzipSync } from "node:zlib"
import type { CheckReads } from "./check-reads.ts"

export type PackedReads = Uint8Array

/** A record's text, uncompressed: about 130,000 files, at the 60 characters a path that a big Vite+ project has. */
export const readsLimit = 8 * 1024 * 1024
/** One compressed record. An attempt holds two (its own and its prediction) beside its output, in 2 MB. */
export const packedLimit = 768 * 1024

/** Undefined when it is too big to keep. */
export const packReads = ({ files, dirs, answers }: CheckReads): PackedReads | undefined => {
  const text = new TextEncoder().encode(JSON.stringify([Object.keys(files), Object.keys(dirs), answers ?? {}]))
  if (text.length > readsLimit) return undefined
  const packed = new Uint8Array(gzipSync(text))
  return packed.length > packedLimit ? undefined : packed
}

/** Undefined, as if nothing were known of what the check read, for anything `packReads` didn't write whole, and a name an older tracer spoiled. */
export const unpackReads = (packed: unknown): CheckReads | undefined => {
  if (!(packed instanceof Uint8Array) || packed.length > packedLimit) return undefined
  try {
    const value: unknown = JSON.parse(new TextDecoder().decode(gunzipSync(packed, { maxOutputLength: readsLimit })))
    const paths = (list: unknown): list is ReadonlyArray<string> => Array.isArray(list) && list.every(path => typeof path === "string" && !unreadableName(path))
    if (!Array.isArray(value) || value.length < 2 || value.length > 3 || !paths(value[0]) || !paths(value[1])) return undefined
    const answers: unknown = value[2] ?? {}
    if (typeof answers !== "object" || !Object.values(answers!).every(answer => typeof answer === "string")) return undefined
    const [files, dirs] = value.slice(0, 2).map(list => Object.fromEntries((list as ReadonlyArray<string>).map(path => [path, true] as const)))
    return { files: files!, dirs: dirs!, ...(Object.keys(answers!).length ? { answers: answers! } : {}) }
  } catch { return undefined }
}

/** All that two records hold. Undefined when one is missing, or together they are too big. */
export const withReads = (one: PackedReads | undefined, other: PackedReads | undefined): PackedReads | undefined => {
  const [some, more] = [one, other].map(each => each && unpackReads(each))
  if (!some || !more) return undefined
  const { [Supersede.nothingMore]: nothing, ...answers } = { ...more.answers, ...some.answers }
  // That nothing else was asked has to be true of both.
  const neither = nothing !== undefined && [some, more].every(({ answers }) => answers?.[Supersede.nothingMore] !== undefined)
  return packReads({ files: { ...some.files, ...more.files }, dirs: { ...some.dirs, ...more.dirs }, answers: { ...answers, ...(neither ? { [Supersede.nothingMore]: nothing } : {}) } })
}

/** The first thing the check read that `changes` changed. Only here is a record expanded, and dropped before
 * anything else runs: never two at once. One that can't be read counts as changed, even on the same commit. */
export const changedRead = (packed: PackedReads | undefined, changes: Supersede.CommitChanges): string | undefined => {
  const reads = packed && unpackReads(packed)
  return packed && !reads ? "a record that can't be read" : Supersede.changedInput(reads, changes)
}
