import { appendFileSync, readFileSync, rmSync } from "node:fs"
import { resolve } from "node:path"
import type { CheckCache } from "@effect-ci/ci"
import {
  canonical, inputEvidenceCheckCache, inputEvidenceMismatchAt, receiptSubject, traceRun, type TrustedEvidence,
} from "@effect-ci/ci/input-evidence"
import * as Effect from "effect/Effect"

// A PEM value, or a path to a PEM file (relative to the project root).
const pem = (root: string, value: string | undefined): string | undefined =>
  !value ? undefined : value.includes("-----BEGIN ") ? value : readFileSync(resolve(root, value), "utf8")

/**
 * Signed input evidence for `reuse: true` checks, with no project code: set
 * `EFFECT_CI_CHECK_PUBLIC_KEY` to verify (CI), and `EFFECT_CI_CHECK_PRIVATE_KEY`
 * to also sign passing runs (a trusted agent or developer). Each is a PEM or a
 * path to one. Evidence lives in the project's `refs/notes/effect-ci-inputs`.
 */
export const environmentCheckCache = (root: string, env: NodeJS.ProcessEnv = process.env): CheckCache | undefined => {
  const publicKey = pem(root, env.EFFECT_CI_CHECK_PUBLIC_KEY)
  if (!publicKey) return undefined
  const privateKey = pem(root, env.EFFECT_CI_CHECK_PRIVATE_KEY)
  return inputEvidenceCheckCache({ cwd: root, publicKey, ...(privateKey ? { privateKey } : {}) })
}

export interface ReceiptHost {
  /** The host's origin, such as https://effect-ci.example.workers.dev. */
  readonly url: string
  readonly headers: () => Promise<Headers>
  /** The project's Artifacts repository on that host. */
  readonly repo: string
}

/**
 * Host-issued receipts: after a `reuse: true` Vite+ check passes here, submit what it
 * read to the host, which signs a receipt bound to this repository, check and
 * evidence, and to the Access identity that sent it. The host's own runs then report
 * the check `verified` when their container workspace matches. Never reuses locally;
 * the local Vite+ cache already does. A failed submission never fails the run.
 */
export const receiptCheckCache = (host: ReceiptHost, fetchImpl: typeof fetch = fetch): CheckCache => ({
  lookup: () => Effect.succeed(false),
  record: request => Effect.gen(function* () {
    const subject = receiptSubject(request, host.repo)
    // `reuse: { agents: false }`: the host never reuses an agent's pass for this check.
    if (!subject || request.workspace.kind !== "local" || request.policy.agents === false) return
    const evidence = traceRun(request.workspace.cwd, subject.task)
    if (!evidence) {
      yield* Effect.logWarning(`${request.stepId}: Vite+ did not trace a cached run, so there is no evidence for a receipt`)
      return
    }
    const { repo, ...rest } = subject
    const response = yield* Effect.tryPromise(async () => fetchImpl(new URL("/receipts", host.url), {
      method: "POST", headers: await host.headers(), body: JSON.stringify({ repo, subject: rest, evidence }),
    }))
    if (response.status !== 201) {
      yield* Effect.logWarning(`${request.stepId}: the host did not issue a receipt (${response.status} ${(yield* Effect.promise(() => response.text())).slice(0, 200)})`)
      return
    }
    const { claim } = (yield* Effect.promise(() => response.json())) as { claim: { agent: string; evidence: string } }
    yield* Effect.logWarning(`${request.stepId}: receipt from ${new URL(host.url).host} for ${claim.agent} (evidence ${claim.evidence.slice(0, 12)})`)
  }).pipe(Effect.catch(error => Effect.logWarning(`${request.stepId}: could not submit evidence for a receipt: ${String(error)}`))),
})

let trusted: ReadonlyArray<TrustedEvidence> = []
let hostEvidence: string | undefined

/** Called by the container entrypoint only, before any project code runs. */
export const loadTrustedEvidence = (path: string | undefined): void => {
  if (!path) return
  try {
    trusted = JSON.parse(readFileSync(path, "utf8"))
  } catch {
    trusted = []
  }
  try { rmSync(path) } catch { /* already gone */ }
}

/** Called by the container entrypoint only: where this host run reports the
 * evidence of its own passing `reuse: true` checks. The host reads the file after
 * the run passes and signs a receipt for each line (agent `host-run:<run>`). */
export const recordHostEvidence = (path: string | undefined): void => { hostEvidence = path || undefined }

/** Host runs are the host's own work, not an agent's: their receipts also answer
 * checks that refuse agents' passes (`reuse: { agents: false }`). */
const hostRun = (agent: string) => agent.startsWith("host-run:")

/**
 * Host-side reuse, inside the host's container: a `reuse: true` check is `verified`
 * when the host vouched for evidence of a pass of the same check (a receipt it signed)
 * and this checkout still has every input that evidence names. When the host asked
 * for it, a check that ran and passed reports what it read, for the host to sign.
 */
export const trustedEvidenceCheckCache = (entries: ReadonlyArray<TrustedEvidence>, evidencePath?: string): CheckCache => ({
  lookup: request => Effect.gen(function* () {
    const subject = receiptSubject(request, "")
    if (!subject || request.workspace.kind !== "local") return false
    const { repo: _, ...check } = subject
    for (const entry of entries) {
      if (canonical(entry.subject) !== canonical(check)) continue
      // Gates deploys or security: only the host's own runs vouch for it, never an agent.
      if (request.policy.agents === false && !hostRun(entry.agent)) continue
      const mismatch = inputEvidenceMismatchAt(request.workspace.cwd, entry.evidence)
      if (mismatch === undefined) {
        yield* Effect.logWarning(`${request.stepId}: verified by the receipt for ${entry.agent} (${entry.issuedAt})`)
        return true
      }
      yield* Effect.logWarning(`${request.stepId}: the receipt for ${entry.agent} (${entry.issuedAt}) does not match: ${mismatch}`)
    }
    return false
  }),
  record: request => Effect.gen(function* () {
    if (!evidencePath) return
    const subject = receiptSubject(request, "")
    if (!subject || request.workspace.kind !== "local") return
    const evidence = traceRun(request.workspace.cwd, subject.task)
    if (!evidence) {
      yield* Effect.logWarning(`${request.stepId}: Vite+ did not trace a cached run, so the host cannot vouch for it`)
      return
    }
    const { repo: _, ...check } = subject
    yield* Effect.try(() => appendFileSync(evidencePath, JSON.stringify({ subject: check, evidence }) + "\n")).pipe(
      Effect.catch(error => Effect.logWarning(`${request.stepId}: could not report evidence to the host: ${String(error)}`)),
    )
  }),
})

/** The host's cache in its own container: reuse what it vouched for, and report new passes. */
export const hostTrustedCheckCache = (): CheckCache | undefined =>
  trusted.length || hostEvidence ? trustedEvidenceCheckCache(trusted, hostEvidence) : undefined
