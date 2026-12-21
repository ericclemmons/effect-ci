import { createHash } from "node:crypto"

/** The one place a name is made for something branches or repositories could share: a record, a
 * run, a cache, a snapshot. `kind` is what it is, then every value that makes it its owner's own,
 * exactly as it is. No two different lists give the same key: the values are quoted, never joined,
 * shortened or replaced. */
export const sharedKey = (kind: string, ...values: ReadonlyArray<string>): string => JSON.stringify([kind, ...values])

/** `sharedKey` where only letters and digits fit, or where the values are long. */
export const sharedDigest = (kind: string, ...values: ReadonlyArray<string>): string =>
  createHash("sha256").update(sharedKey(kind, ...values)).digest("hex")
