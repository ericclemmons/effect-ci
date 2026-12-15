/**
 * This oracle owns when a hosted check is skipped because of a signed note:
 * `hostedCheckCache(...).lookup` and `.record` in src/check-cache.ts, and
 * `hostedCheckBytes`, `verifyHostedCheckEvidence` and
 * `verifyEnrolledCheckEvidence` in src/check-evidence.ts. A hit means the
 * runner skips the command and reports it passed, so a wrong hit is a check
 * that never ran.
 *
 * ```ts
 * lookup(request)  // → true: a note on this exact commit, signed by a key enrolled for this check, binding these inputs
 * lookup(request)  // → false after a squash merge, even when the tree is identical
 * lookup(request)  // → false when a rebase copied the old commit's note onto the new one
 * lookup(request)  // → false when the key is enrolled for another repository or command
 * ```
 *
 * "Exact-commit reuse only. Squash/rebase/integration commits require new
 * evidence" (trusted-runner-receipts.md). A note is a JSON statement that a
 * key signed over a fixed byte layout: this repository, this commit, this
 * workflow, step and command, under this policy, toolchain and prepared
 * source. It is found on GitHub under the commit it is attached to.
 *
 * For every request, runner identity, set of notes and set of enrollments,
 * `lookup` is true exactly when: the request is commit-scoped for a Git source
 * in the reader's repository whose revision is the event's, a 40-hex SHA; the
 * runner's identity names that repository, commit, workflow, step and command,
 * and is complete (non-empty workflow and step of at most 256 characters, a
 * command of at most 8192, three 64-hex digests); a note of at most 24,576
 * bytes is attached to that commit; the note is version 1, names a valid key
 * id, carries exactly the nine identity fields, equal to the runner's, and a
 * canonical base64url Ed25519 signature by that key over the documented byte
 * layout; the enrollments (at most 32, each with at most 32 checks, with unique
 * valid key ids) enroll that public Ed25519 key for this repository with this
 * workflow, step, command and policy. Otherwise it is false and the check
 * runs. A request that fails the source or identity condition makes no GitHub
 * request. Every miss tells the host observer one bounded reason naming the
 * stage that decided it, and a hit tells it nothing. `record` makes no request.
 * `verifyEnrolledCheckEvidence`, called directly, returns exactly true or
 * false by the same conditions and never throws. `hostedCheckBytes`, which a
 * separate signer uses, returns the documented layout for a complete check
 * identity (an https repository of at most 512 characters, no credentials)
 * and throws for anything else.
 *
 * The model reads only the history's choices (which commit each note is on,
 * what it binds, who signed it, what is enrolled) and never verifies a
 * signature. The driver signs real Ed25519 notes over its own copy of the
 * documented byte layout, serves them from a fake GitHub that answers like
 * the real API, and records the answer, the requests, and the miss reasons.
 *
 * Limits: the fake GitHub is honest; tampered API replies (src/check-note.ts's
 * integrity checks) are not generated. Revisions are SHA-1; a SHA-256
 * repository always misses.
 */
import { differs, oracleProperty, pass, type Observation } from "@tanstack/oracles"
import * as Effect from "effect/Effect"
import * as fc from "fast-check"
import { createHash } from "node:crypto"
import type * as CI from "@effect-ci/ci"
import type * as Cache from "./check-cache.ts"
import type * as Evidence from "./check-evidence.ts"

const loadCache = (): Promise<typeof Cache> => import("./check-cache.ts")
const loadEvidence = (): Promise<typeof Evidence> => import("./check-evidence.ts")
const LAW = "reuse only exact, enrolled evidence"
const QUIET = "no request before the gates pass"
const REASON = "one bounded reason per miss"
const LAYOUT = "the documented byte layout"

// ---------------------------------------------------------------------------
// Pools. Index 0 is the request's own value; 1 differs; the rest are invalid or at a limit.

/** Own, another, credential-bearing, and 512 / 513 characters long. */
const REPOS = ["https://github.com/owner/fixture", "https://github.com/other/fixture", "https://token@github.com/owner/fixture",
  "https://github.com/owner/" + "r".repeat(487), "https://github.com/owner/" + "r".repeat(488)] as const
const validRepository = (i: number) => i === 0 || i === 1 || i === 3
const REVISIONS = ["a".repeat(40), "b".repeat(40), "main"] as const
const WORKFLOWS = ["hosted-reuse-lab", "release", "", "w".repeat(256), "w".repeat(257)] as const
const STEPS = ["syntax", "deploy", "", "s".repeat(256), "s".repeat(257)] as const
const COMMANDS = ["node --check app.js", "node deploy.js", "", "c".repeat(8192), "c".repeat(8193)] as const
const DIGESTS = ["1".repeat(64), "2".repeat(64), "unknown", "A".repeat(64), ""] as const
const validText = (i: number) => i !== 2 && i !== 4
const validDigest = (i: number) => i <= 1

type Bit = 0 | 1
type Pick = 0 | 1 | 2 | 3 | 4
interface Fields {
  readonly repository: Pick; readonly revision: 0 | 1 | 2; readonly workflow: Pick; readonly step: Pick
  readonly command: Pick; readonly policy: Pick; readonly toolchain: Pick; readonly source: Pick
}
interface Check { readonly workflow: Pick; readonly step: Pick; readonly command: Pick; readonly policy: Pick }
interface Enrollment {
  readonly key: Bit; readonly keyKind: "public" | "private" | "hmac"; readonly repository: Pick
  readonly checks: ReadonlyArray<Check>; readonly checksPad: "none" | "to 32" | "to 33"
  /** This enrollment's own key id is malformed, whatever the others look like. */
  readonly badId: "no" | "a space" | "65 characters"
}
type Form = "signed" | "tampered command" | "tampered digest" | "extra field" | "version 2" | "non-canonical signature" |
  "signature over other inputs" | "not JSON"
type KeyIdForm = "own" | "64 characters" | "65 characters" | "empty" | "a space"
interface TrustHistory {
  /** Through the cache adapter, verifyEnrolledCheckEvidence called directly, or hostedCheckBytes for a local signer. */
  readonly via: "cache" | "direct" | "bytes"
  /** The runner identity's kind; only checks may be reused. */
  readonly kind: "check" | "action"
  readonly scope: "commit" | "none"
  readonly source: "git" | "none"
  readonly sourceRepository: Bit
  readonly dotGit: boolean
  readonly sourceRevision: 0 | 1 | 2
  readonly eventRevision: 0 | 1 | 2
  readonly request: { readonly workflow: Pick; readonly step: Pick; readonly command: Pick }
  /** What the trusted runner computes, or nothing (ineligible); or it throws. */
  readonly identity: Fields | null
  readonly identify: "returns" | "throws" | "throws TypeError" | "throws fetch"
  readonly noteAt: Bit | null
  readonly fanout: boolean
  readonly signed: Fields
  readonly signer: Bit
  readonly form: Form
  readonly padding: "none" | "at limit" | "over limit"
  /** How every key id is spelled, in the note and the enrollments. */
  readonly keyIdForm: KeyIdForm
  readonly enrollments: ReadonlyArray<Enrollment>
  /** Extra enrollments for another repository, with their own ids. */
  readonly enrollPad: "none" | "to 32" | "to 33"
  readonly onMiss: boolean
}

/** Mostly the request's own value, so histories reach the note and the enrollment, not only the first gate. */
const weighted = <A>(own: A, ...others: ReadonlyArray<A>) =>
  fc.oneof({ weight: 20 * others.length, arbitrary: fc.constant(own) }, ...others.map(o => ({ weight: 1, arbitrary: fc.constant(o) })))
const bit = weighted<Bit>(0, 1)
const which = weighted<0 | 1 | 2>(0, 1, 2)
const pick = weighted<Pick>(0, 1, 2, 3, 4)
const fields = fc.record<Fields>({ repository: pick, revision: which, workflow: pick, step: pick, command: pick,
  policy: pick, toolchain: pick, source: pick })
const check = fc.record<Check>({ workflow: pick, step: pick, command: pick, policy: pick })
const trustHistory: fc.Arbitrary<TrustHistory> = fc.record<TrustHistory>({
  via: weighted<TrustHistory["via"]>("cache", "direct", "bytes"),
  kind: weighted<TrustHistory["kind"]>("check", "action"),
  scope: weighted<TrustHistory["scope"]>("commit", "none"),
  source: weighted<TrustHistory["source"]>("git", "none"),
  sourceRepository: bit, dotGit: fc.boolean(), sourceRevision: which, eventRevision: which,
  request: fc.record({ workflow: pick, step: pick, command: pick }),
  identity: fc.option(fields, { freq: 15 }),
  identify: weighted<TrustHistory["identify"]>("returns", "throws", "throws TypeError", "throws fetch"),
  noteAt: fc.option(bit, { freq: 10 }),
  fanout: fc.boolean(),
  signed: fields, signer: bit,
  form: weighted<Form>("signed", "tampered command", "tampered digest", "extra field", "version 2",
    "non-canonical signature", "signature over other inputs", "not JSON"),
  padding: weighted<TrustHistory["padding"]>("none", "at limit", "over limit"),
  keyIdForm: weighted<KeyIdForm>("own", "64 characters", "65 characters", "empty", "a space"),
  enrollments: fc.array(fc.record<Enrollment>({
    key: bit, keyKind: weighted<Enrollment["keyKind"]>("public", "private", "hmac"), repository: pick, badId: weighted<Enrollment["badId"]>("no", "a space", "65 characters"),
    checks: fc.array(check, { minLength: 1, maxLength: 3 }), checksPad: weighted<Enrollment["checksPad"]>("none", "to 32", "to 33"),
  }), { minLength: 1, maxLength: 3 }),
  enrollPad: weighted<TrustHistory["enrollPad"]>("none", "to 32", "to 33"),
  onMiss: weighted(true, false),
})

const keyId = (key: Bit, form: KeyIdForm) => {
  const own = `k${key}`
  switch (form) {
    case "own": return own
    case "64 characters": return own.padEnd(64, "x")
    case "65 characters": return own.padEnd(65, "x")
    case "empty": return ""
    case "a space": return `${own} x`
  }
}
const identityOf = (f: Fields, kind: "check" | "action" = "check") => ({
  kind: kind as "check", repository: REPOS[f.repository], revision: REVISIONS[f.revision],
  workflowId: WORKFLOWS[f.workflow], stepId: STEPS[f.step], command: COMMANDS[f.command],
  policyDigest: DIGESTS[f.policy], toolchainDigest: DIGESTS[f.toolchain], sourceDigest: DIGESTS[f.source],
})
/** The documented byte layout a separate signer uses; the oracle's own copy, not production's. */
const layout = (identity: ReturnType<typeof identityOf>) => new TextEncoder().encode(JSON.stringify(["effect-ci-hosted-check", 1,
  identity.kind, identity.repository, identity.revision, identity.workflowId, identity.stepId, identity.command,
  identity.policyDigest, identity.toolchainDigest, identity.sourceDigest]))
const sameFields = (a: Fields, b: Fields) => (Object.keys(a) as Array<keyof Fields>).every(k => a[k] === b[k])
const complete = (f: Fields) => validRepository(f.repository) && f.revision !== 2 && validText(f.workflow) && validText(f.step) && validText(f.command) &&
  validDigest(f.policy) && validDigest(f.toolchain) && validDigest(f.source)

// ---------------------------------------------------------------------------
// Model.

const padCount = (pad: "none" | "to 32" | "to 33", n: number) => pad === "none" ? n : pad === "to 32" ? Math.max(n, 32) : Math.max(n, 33)
/** The verifier's conditions, for an identity it is asked to check. */
const verifies = (h: TrustHistory, id: Fields | null) => {
  if (id === null || h.kind !== "check" || !complete(id) || !(h.keyIdForm === "own" || h.keyIdForm === "64 characters")) return false
  const keys = h.enrollments.map(e => e.key)
  const valid = padCount(h.enrollPad, h.enrollments.length) <= 32 && new Set(keys).size === keys.length && h.enrollments.every(e => e.badId === "no") &&
    h.enrollments.every(e => padCount(e.checksPad, e.checks.length) <= 32)
  const enrolled = h.enrollments.some(e => e.key === h.signer && e.keyKind === "public" && e.repository === id.repository &&
    e.checks.some(c => c.workflow === id.workflow && c.step === id.step && c.command === id.command && c.policy === id.policy))
  return valid && enrolled && h.form === "signed" && h.padding !== "over limit" && sameFields(h.signed, id)
}

interface Owed {
  readonly hit?: boolean; readonly fetched?: boolean; readonly reasons?: ReadonlyArray<string> | null
  readonly record?: "read-only"; readonly result?: boolean; readonly bytes?: string
}
const owed = (h: TrustHistory): Owed => {
  if (h.via === "direct") return { result: h.noteAt !== null && verifies(h, h.identity) }
  if (h.via === "bytes") return { bytes: h.identity && h.kind === "check" && complete(h.identity)
    ? new TextDecoder().decode(layout(identityOf(h.identity))) : "throws" }
  const miss = (reason: string, fetched: boolean): Owed => ({ hit: false, fetched, reasons: h.onMiss ? [reason] : null, record: "read-only" })
  if (!(h.scope === "commit" && h.source === "git" && h.sourceRepository === 0 && h.sourceRevision === h.eventRevision &&
    h.sourceRevision !== 2)) return miss("source", false)
  if (h.identify === "throws") return miss("identity:exception", false)
  if (h.identify === "throws TypeError") return miss("identity:type-error", false)
  if (h.identify === "throws fetch") return miss("identity:fetch", false)
  const id = h.identity
  if (id === null || h.kind !== "check" || id.repository !== 0 || id.revision !== h.sourceRevision || id.workflow !== h.request.workflow ||
    id.step !== h.request.step || id.command !== h.request.command) return miss("identity", false)
  if (!complete(id)) return miss("canonical-inputs:exception", false)
  if (h.noteAt !== h.sourceRevision || h.padding === "over limit") return miss("note-unavailable", true)
  return verifies(h, id) ? { hit: true, fetched: true, reasons: h.onMiss ? [] : null, record: "read-only" } : miss("signature", true)
}

const states = (h: TrustHistory, e: Owed) => {
  if (h.via === "direct") return [e.result ? "direct hit" : "direct miss"]
  if (h.via === "bytes") return [e.bytes === "throws" ? "bytes refused" : "bytes"]
  const s = [e.hit ? "hit" : e.fetched ? "miss after reading" : "miss before reading"]
  if (e.fetched && h.identity && h.noteAt !== null && h.noteAt !== h.sourceRevision) s.push("note on another commit")
  if (e.fetched && h.identity && h.noteAt === h.sourceRevision && !sameFields(h.signed, h.identity)) s.push("note binds other inputs")
  return s
}

// ---------------------------------------------------------------------------
// Driver: real keys, real notes, a fake GitHub that answers like the API.

const KEYS = await Promise.all([0, 1].map(() => crypto.subtle.generateKey("Ed25519", false, ["sign", "verify"]) as Promise<CryptoKeyPair>))
const HMAC = await crypto.subtle.generateKey({ name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"])
const LIMIT = 24_576

const noteText = async (h: TrustHistory): Promise<string> => {
  if (h.form === "not JSON") return "advisory: passed"
  const identity = identityOf(h.signed)
  const signedOver = h.form === "signature over other inputs" ? { ...identity, sourceDigest: "3".repeat(64) } : identity
  let signature = Buffer.from(await crypto.subtle.sign("Ed25519", KEYS[h.signer]!.privateKey, layout(signedOver))).toString("base64url")
  if (h.form === "non-canonical signature") {
    // The last character carries 2 data bits and 4 unused ones: set an unused bit.
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"
    signature = signature.slice(0, -1) + alphabet[alphabet.indexOf(signature.at(-1)!) | 1]
  }
  const shown = h.form === "tampered command" ? { ...identity, command: COMMANDS[h.signed.command === 0 ? 1 : 0] }
    : h.form === "tampered digest" ? { ...identity, sourceDigest: DIGESTS[h.signed.source === 0 ? 1 : 0] }
    : h.form === "extra field" ? { ...identity, note: "unsigned" } : identity
  const text = JSON.stringify({ version: h.form === "version 2" ? 2 : 1, keyId: keyId(h.signer, h.keyIdForm), identity: shown, signature })
  return h.padding === "none" ? text : text.padEnd(h.padding === "at limit" ? LIMIT : LIMIT + 1, " ")
}

const fakeGitHub = (note: string | undefined, path: string | undefined, calls: string[]) => {
  const blobSha = note === undefined ? "0".repeat(40)
    : createHash("sha1").update(`blob ${Buffer.byteLength(note)}\0`).update(note).digest("hex")
  const base = "https://api.github.com/repos/owner/fixture/git/"
  const replies: Record<string, unknown> = {
    "ref/notes/effect-ci-hosted-checks-v1": { ref: "refs/notes/effect-ci-hosted-checks-v1", object: { type: "commit", sha: "e".repeat(40) } },
    [`commits/${"e".repeat(40)}`]: { sha: "e".repeat(40), tree: { sha: "f".repeat(40) } },
    [`trees/${"f".repeat(40)}?recursive=1`]: { sha: "f".repeat(40), truncated: false,
      tree: path === undefined ? [] : [{ path, type: "blob", mode: "100644", sha: blobSha }] },
    ...(note === undefined ? {} : { [`blobs/${blobSha}`]: { sha: blobSha, encoding: "base64", size: Buffer.byteLength(note),
      content: Buffer.from(note).toString("base64") } }),
  }
  return async (url: string) => {
    calls.push(url)
    const reply = url.startsWith(base) ? replies[url.slice(base.length)] : undefined
    return reply === undefined ? new Response("{}", { status: 404 }) : new Response(JSON.stringify(reply), { status: 200 })
  }
}

const enrollmentsOf = (h: TrustHistory) => {
  const own = h.enrollments.map(e => ({
    keyId: e.badId === "a space" ? `k${e.key} x` : e.badId === "65 characters" ? `k${e.key}`.padEnd(65, "x") : keyId(e.key, h.keyIdForm),
    publicKey: e.keyKind === "hmac" ? HMAC : e.keyKind === "private" ? KEYS[e.key]!.privateKey : KEYS[e.key]!.publicKey,
    repository: REPOS[e.repository],
    checks: Array.from({ length: padCount(e.checksPad, e.checks.length) }, (_, i) => {
      const c = e.checks[i] ?? { workflow: 1, step: 1, command: 1, policy: 1 }
      return { workflowId: WORKFLOWS[c.workflow], stepId: STEPS[c.step], command: COMMANDS[c.command], policyDigest: DIGESTS[c.policy] }
    }),
  }))
  const pads = Array.from({ length: padCount(h.enrollPad, own.length) - own.length }, (_, i) => ({
    keyId: `p${i}`, publicKey: KEYS[1]!.publicKey, repository: REPOS[1],
    checks: [{ workflowId: WORKFLOWS[0], stepId: STEPS[0], command: COMMANDS[0], policyDigest: DIGESTS[0] }],
  }))
  return [...own, ...pads]
}

const identifyFor = (h: TrustHistory) => async () => {
  if (h.identify === "throws") throw new Error("private diagnostic payload")
  if (h.identify === "throws TypeError") throw new TypeError("private diagnostic payload")
  if (h.identify === "throws fetch") throw new Error("fetch failed: private diagnostic payload")
  return h.identity ? identityOf(h.identity, h.kind) : undefined
}

const H = (overrides: Partial<TrustHistory>): TrustHistory => {
  const own: Fields = { repository: 0, revision: 0, workflow: 0, step: 0, command: 0, policy: 0, toolchain: 0, source: 0 }
  return {
    via: "cache", kind: "check", scope: "commit", source: "git", sourceRepository: 0, dotGit: false, sourceRevision: 0, eventRevision: 0,
    request: { workflow: 0, step: 0, command: 0 }, identity: own, identify: "returns", noteAt: 0, fanout: false, signed: own,
    signer: 0, form: "signed", padding: "none", keyIdForm: "own",
    enrollments: [{ key: 0, keyKind: "public", repository: 0, checks: [{ workflow: 0, step: 0, command: 0, policy: 0 }], checksPad: "none", badId: "no" }],
    enrollPad: "none", onMiss: true, ...overrides,
  }
}
const OWN: Fields = { repository: 0, revision: 0, workflow: 0, step: 0, command: 0, policy: 0, toolchain: 0, source: 0 }
/** After a squash, rebase or merge, the runner is on commit b with the same tree (same prepared source). */
const ON_B: Fields = { ...OWN, revision: 1 }
const enroll = (c: Partial<Check>, e: Partial<Enrollment> = {}): Enrollment =>
  ({ key: 0, keyKind: "public", repository: 0, checks: [{ workflow: 0, step: 0, command: 0, policy: 0, ...c }], checksPad: "none", badId: "no", ...e })
/** Request, identity, note and enrollment all at one value. */
const everywhere = (f: Partial<Fields>, r: Partial<TrustHistory["request"]> = f) =>
  H({ request: { workflow: r.workflow ?? 0, step: r.step ?? 0, command: r.command ?? 0 }, identity: { ...OWN, ...f }, signed: { ...OWN, ...f },
    enrollments: [enroll({ workflow: f.workflow ?? 0, step: f.step ?? 0, command: f.command ?? 0, policy: f.policy ?? 0 })] })

oracleProperty({
  id: "check-trust/exact-evidence",
  law: {
    statement: "For every request, runner identity, note and enrollment set, lookup is true exactly when the request is commit-scoped for a Git source in the reader's repository at the event's 40-hex revision; the runner's complete identity names that repository, commit, workflow, step and command; a note of at most 24,576 bytes is attached to that commit, is version 1 with a valid key id, exactly the nine identity fields equal to the runner's and a canonical Ed25519 signature over the documented byte layout; and the enrollments (at most 32, each with at most 32 checks, unique valid key ids) enroll that public key for this repository, workflow, step, command and policy. A request failing the source or identity condition makes no GitHub request; every miss reports one bounded reason naming its stage, a hit none; record makes no request; verifyEnrolledCheckEvidence returns exactly true or false by the same conditions and never throws; and hostedCheckBytes returns the documented layout [\"effect-ci-hosted-check\", 1, kind, repository, revision, workflowId, stepId, command, policyDigest, toolchainDigest, sourceDigest] for a complete check identity (an https repository of at most 512 characters with no credentials) and throws for anything else.",
    authority: "packages/cloudflare/src/trusted-runner-receipts.md § Boundaries: \"Exact-commit reuse only. Squash/rebase/integration commits require new evidence.\" check-evidence.ts: \"A valid signature alone does not authorize reuse\"; hostedCheckBytes: \"Stable versioned bytes for a separate, explicit local signer.\" check-evidence.test.ts and check-cache.test.ts: every input bound; enrolled signer cannot authorize another repository, workflow, check, command or policy; ambiguous and oversized enrollment misses; foreign/event-mismatched/non-Git identities fail before note retrieval; miss observations expose only bounded stages; record is read-only.",
    limits: "The fake GitHub is honest: tampered API replies are not generated. Revisions are SHA-1.",
  },
  owns: ["src/check-cache.ts#hostedCheckCache", "src/check-evidence.ts#verifyEnrolledCheckEvidence",
    "src/check-evidence.ts#verifyHostedCheckEvidence", "src/check-evidence.ts#hostedCheckBytes"],
  histories: {
    arbitrary: trustHistory,
    runs: 400, fixedSeeds: [20261205],
    states: ["hit", "miss after reading", "miss before reading", "note on another commit", "note binds other inputs",
      "direct hit", "direct miss", "bytes", "bytes refused"],
    constructed: [
      { name: "exact commit", enters: ["hit"], build: () => H({}) },
      { name: "exact commit, fanned-out note path", enters: ["hit"], build: () => H({ fanout: true }) },
      { name: "squash with an identical tree", enters: ["miss after reading", "note on another commit"],
        build: () => H({ sourceRevision: 1, eventRevision: 1, identity: ON_B, noteAt: 0, signed: OWN }) },
      { name: "rebase copied the note", enters: ["miss after reading", "note binds other inputs"],
        build: () => H({ sourceRevision: 1, eventRevision: 1, identity: ON_B, noteAt: 1, signed: OWN }) },
      { name: "toolchain changed since signing", enters: ["miss after reading", "note binds other inputs"],
        build: () => H({ identity: { ...OWN, toolchain: 1 } }) },
      { name: "key enrolled for another repository", enters: ["miss after reading"], build: () => H({ enrollments: [enroll({}, { repository: 1 })] }) },
      { name: "key enrolled for another command", enters: ["miss after reading"], build: () => H({ enrollments: [enroll({ command: 1 })] }) },
      { name: "duplicate key ids", enters: ["miss after reading"], build: () => H({ enrollments: [enroll({}), enroll({}, { repository: 1 })] }) },
      { name: "unenrolled signer", enters: ["miss after reading"], build: () => H({ signer: 1 }) },
      { name: "private key enrolled", enters: ["miss after reading"], build: () => H({ enrollments: [enroll({}, { keyKind: "private" })] }) },
      { name: "HMAC key enrolled", enters: ["miss after reading"], build: () => H({ enrollments: [enroll({}, { keyKind: "hmac" })] }) },
      ...(["non-canonical signature", "tampered command", "tampered digest", "extra field", "version 2",
        "signature over other inputs", "not JSON"] as const).map(form =>
        ({ name: form, enters: ["miss after reading"], build: () => H({ form }) })),
      { name: "branch name, not a commit", enters: ["miss before reading"], build: () => H({ sourceRevision: 2, eventRevision: 2 }) },
      { name: "event names another commit", enters: ["miss before reading"], build: () => H({ eventRevision: 1 }) },
      { name: "ineligible step", enters: ["miss before reading"], build: () => H({ identity: null }) },
      { name: "runner names another step", enters: ["miss before reading"], build: () => everywhere({ step: 1 }, {}) },
      { name: "runner names another workflow", enters: ["miss before reading"], build: () => everywhere({ workflow: 1 }, {}) },
      { name: "runner names another command", enters: ["miss before reading"], build: () => everywhere({ command: 1 }, {}) },
      { name: "runner names another commit", enters: ["miss before reading"], build: () => H({ identity: ON_B, signed: ON_B, noteAt: 0 }) },
      { name: "an unknown policy digest", enters: ["miss before reading"], build: () => everywhere({ policy: 2 }) },
      { name: "an empty command", enters: ["miss before reading"], build: () => everywhere({ command: 2 }) },
      { name: "a 256-character step", enters: ["hit"], build: () => everywhere({ step: 3 }) },
      { name: "a 257-character step", enters: ["miss before reading"], build: () => everywhere({ step: 4 }) },
      { name: "a 256-character workflow", enters: ["hit"], build: () => everywhere({ workflow: 3 }) },
      { name: "a 257-character workflow", enters: ["miss before reading"], build: () => everywhere({ workflow: 4 }) },
      { name: "an 8192-character command", enters: ["hit"], build: () => everywhere({ command: 3 }) },
      { name: "an 8193-character command", enters: ["miss before reading"], build: () => everywhere({ command: 4 }) },
      { name: "an uppercase toolchain digest", enters: ["miss before reading"], build: () => everywhere({ toolchain: 3 }) },
      { name: "an empty source digest", enters: ["miss before reading"], build: () => everywhere({ source: 4 }) },
      { name: "64-character key ids", enters: ["hit"], build: () => H({ keyIdForm: "64 characters" }) },
      { name: "65-character key ids", enters: ["miss after reading"], build: () => H({ keyIdForm: "65 characters" }) },
      { name: "empty key ids", enters: ["miss after reading"], build: () => H({ keyIdForm: "empty" }) },
      { name: "a key id with a space", enters: ["miss after reading"], build: () => H({ keyIdForm: "a space" }) },
      { name: "32 enrollments", enters: ["hit"], build: () => H({ enrollPad: "to 32" }) },
      { name: "33 enrollments", enters: ["miss after reading"], build: () => H({ enrollPad: "to 33" }) },
      { name: "32 checks", enters: ["hit"], build: () => H({ enrollments: [enroll({}, { checksPad: "to 32" })] }) },
      { name: "33 checks", enters: ["miss after reading"], build: () => H({ enrollments: [enroll({}, { checksPad: "to 33" })] }) },
      { name: "a note at the size limit", enters: ["hit"], build: () => H({ padding: "at limit" }) },
      { name: "a note one byte over", enters: ["miss after reading"], build: () => H({ padding: "over limit" }) },
      { name: "identify throws", enters: ["miss before reading"], build: () => H({ identify: "throws" }) },
      { name: "identify throws a TypeError", enters: ["miss before reading"], build: () => H({ identify: "throws TypeError" }) },
      { name: "identify fails to fetch", enters: ["miss before reading"], build: () => H({ identify: "throws fetch" }) },
      { name: "no source, no observer", enters: ["miss before reading"], build: () => H({ source: "none", onMiss: false }) },
      { name: "no note, no observer", enters: ["miss after reading"], build: () => H({ noteAt: null, onMiss: false }) },
      { name: "direct: exact", enters: ["direct hit"], build: () => H({ via: "direct" }) },
      { name: "direct: at the size limit", enters: ["direct hit"], build: () => H({ via: "direct", padding: "at limit" }) },
      { name: "direct: one byte over", enters: ["direct miss"], build: () => H({ via: "direct", padding: "over limit" }) },
      { name: "direct: no note", enters: ["direct miss"], build: () => H({ via: "direct", noteAt: null }) },
      { name: "direct: no identity", enters: ["direct miss"], build: () => H({ via: "direct", identity: null }) },
      { name: "direct: 33 enrollments", enters: ["direct miss"], build: () => H({ via: "direct", enrollPad: "to 33" }) },
      { name: "direct: duplicate key ids", enters: ["direct miss"], build: () => H({ via: "direct", enrollments: [enroll({}), enroll({}, { repository: 1 })] }) },
      { name: "direct: a space in key ids", enters: ["direct miss"], build: () => H({ via: "direct", keyIdForm: "a space" }) },
      { name: "direct: version 2", enters: ["direct miss"], build: () => H({ via: "direct", form: "version 2" }) },
      { name: "direct: tampered digest", enters: ["direct miss"], build: () => H({ via: "direct", form: "tampered digest" }) },
      { name: "direct: an unknown policy digest", enters: ["direct miss"], build: () => ({ ...everywhere({ policy: 2 }), via: "direct" as const }) },
      { name: "direct: non-canonical signature", enters: ["direct miss"], build: () => H({ via: "direct", form: "non-canonical signature" }) },
      { name: "direct: a credential-bearing repository", enters: ["direct miss"], build: () =>
        ({ ...everywhere({ repository: 2 }), via: "direct" as const, enrollments: [enroll({}, { repository: 2 })] }) },
      { name: "direct: a 512-character repository", enters: ["direct hit"], build: () =>
        ({ ...everywhere({ repository: 3 }), via: "direct" as const, enrollments: [enroll({}, { repository: 3 })] }) },
      { name: "direct: a 513-character repository", enters: ["direct miss"], build: () =>
        ({ ...everywhere({ repository: 4 }), via: "direct" as const, enrollments: [enroll({}, { repository: 4 })] }) },
      { name: "direct: an action", enters: ["direct miss"], build: () => H({ via: "direct", kind: "action" }) },
      { name: "an action, not a check", enters: ["miss before reading"], build: () => H({ kind: "action" }) },
      { name: "key enrolled for another step", enters: ["miss after reading"], build: () => H({ enrollments: [enroll({ step: 1 })] }) },
      { name: "key enrolled for another workflow", enters: ["miss after reading"], build: () => H({ enrollments: [enroll({ workflow: 1 })] }) },
      { name: "key enrolled for another policy", enters: ["miss after reading"], build: () => H({ enrollments: [enroll({ policy: 1 })] }) },
      { name: "another enrollment has a bad id", enters: ["miss after reading"], build: () =>
        H({ enrollments: [enroll({}), enroll({}, { key: 1, repository: 1, badId: "a space" })] }) },
      { name: "another enrollment has a 65-character id", enters: ["miss after reading"], build: () =>
        H({ enrollments: [enroll({}), enroll({}, { key: 1, repository: 1, badId: "65 characters" })] }) },
      { name: "bytes: the documented layout", enters: ["bytes"], build: () => H({ via: "bytes" }) },
      { name: "bytes: an action", enters: ["bytes refused"], build: () => H({ via: "bytes", kind: "action" }) },
      { name: "bytes: a credential-bearing repository", enters: ["bytes refused"], build: () => H({ via: "bytes", identity: { ...OWN, repository: 2 } }) },
      { name: "bytes: a 513-character repository", enters: ["bytes refused"], build: () => H({ via: "bytes", identity: { ...OWN, repository: 4 } }) },
      { name: "bytes: no identity", enters: ["bytes refused"], build: () => H({ via: "bytes", identity: null }) },
      { name: "direct: private key", enters: ["direct miss"], build: () => H({ via: "direct", enrollments: [enroll({}, { keyKind: "private" })] }) },
    ],
  },
  model: h => owed(h),
  reached: (h, _trace, expected) => states(h, expected as Owed),
  driver: async (h, observe) => {
    const [cache, evidence] = await Promise.all([loadCache(), loadEvidence()]).catch(() => [undefined, undefined])
    if (!cache || !evidence) return observe(h.via === "direct" ? "result" : h.via === "bytes" ? "bytes" : "hit", "the module failed to load")
    if (h.via === "bytes") {
      try { observe("bytes", new TextDecoder().decode(evidence.hostedCheckBytes((h.identity ? identityOf(h.identity, h.kind) : undefined) as never))) }
      catch { observe("bytes", "throws") }
      return
    }
    const note = h.noteAt === null ? undefined : await noteText(h)
    const enrollments = enrollmentsOf(h) as unknown as ReadonlyArray<Evidence.HostedCheckEnrollment>
    if (h.via === "direct") {
      try { observe("result", await evidence.verifyEnrolledCheckEvidence(note, (h.identity ? identityOf(h.identity, h.kind) : undefined) as never, enrollments)) }
      catch (error) { observe("result", `throws: ${String(error)}`) }
      return
    }
    const calls: string[] = [], reasons: string[] = []
    const at = h.noteAt === null ? undefined : REVISIONS[h.noteAt]
    const path = at && h.fanout ? `${at.slice(0, 2)}/${at.slice(2)}` : at
    const adapter = cache.hostedCheckCache({
      reader: { repository: "owner/fixture", request: fakeGitHub(note, path, calls) },
      enrollments, identify: identifyFor(h),
      ...(h.onMiss ? { onMiss: (reason: string) => { reasons.push(reason) } } : {}),
    })
    const request = {
      command: COMMANDS[h.request.command], workflowId: WORKFLOWS[h.request.workflow], stepId: STEPS[h.request.step],
      policy: h.scope === "commit" ? { scope: "commit" } : {}, workspace: { root: "/lab" },
      event: { _tag: "Push", raw: { provider: "github" }, sha: REVISIONS[h.eventRevision], ...(h.source === "git" ? { source: { kind: "git",
        repository: REPOS[h.sourceRepository] + (h.dotGit ? ".git" : ""), revision: REVISIONS[h.sourceRevision] } } : {}) },
    } as unknown as CI.CheckCacheRequest
    try { observe("hit", await Effect.runPromise(adapter.lookup(request))) } catch (error) { observe("hit", `throws: ${String(error)}`) }
    observe("fetched", calls.length > 0)
    observe("reasons", h.onMiss ? reasons : null)
    const before = calls.length
    try {
      await Effect.runPromise(adapter.record(request, { exitCode: 0, stdout: "", stderr: "" } as never))
      observe("record", calls.length === before ? "read-only" : "made a request")
    } catch (error) { observe("record", `throws: ${String(error)}`) }
  },
  check: (h, trace: ReadonlyArray<Observation>, expected) => {
    const e = expected as Owed, seen = (c: string) => trace.find(o => o.checkpoint === c)?.value
    if (h.via === "direct") return differs("result", LAW, seen("result"), e.result) ?? pass
    if (h.via === "bytes") return differs("bytes", LAYOUT, seen("bytes"), e.bytes) ?? pass
    return differs("hit", LAW, seen("hit"), e.hit) ?? differs("fetched", QUIET, seen("fetched"), e.fetched) ??
      differs("reasons", REASON, seen("reasons"), e.reasons) ?? differs("record", QUIET, seen("record"), e.record) ?? pass
  },
  calibrations: [
    { name: "reuses across a squash", law: LAW, history: { constructed: "squash with an identical tree" },
      corrupt: trace => trace.map(o => o.checkpoint === "hit" ? { ...o, value: true } : o) },
    { name: "trusts a key enrolled elsewhere", law: LAW, history: { constructed: "key enrolled for another repository" },
      corrupt: trace => trace.map(o => o.checkpoint === "hit" ? { ...o, value: true } : o) },
    { name: "fetches for a branch name", law: QUIET, history: { constructed: "branch name, not a commit" },
      corrupt: trace => trace.map(o => o.checkpoint === "fetched" ? { ...o, value: true } : o) },
    { name: "echoes the upstream error", law: REASON, history: { constructed: "identify throws" },
      corrupt: trace => trace.map(o => o.checkpoint === "reasons" ? { ...o, value: ["identity:private diagnostic payload"] } : o) },
    { name: "direct returns undefined", law: LAW, history: { constructed: "direct: no note" },
      corrupt: trace => trace.map(o => o.checkpoint === "result" ? { ...o, value: undefined } : o) },
  ],
})
