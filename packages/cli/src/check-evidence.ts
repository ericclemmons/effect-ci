import { execFileSync } from "node:child_process"
import { appendFileSync, readFileSync, rmSync } from "node:fs"
import { resolve } from "node:path"
import type { CheckCache } from "@effect-ci/ci"
import {
  canonical, inputEvidenceCheckCache, inputEvidenceMismatchAt, receiptSubject, traceRun, writesNothing, type TrustedEvidence,
} from "@effect-ci/ci/input-evidence"
import * as Effect from "effect/Effect"

// A PEM value, or a path to a PEM file (relative to the project root).
const pem = (root: string, value: string | undefined): string | undefined =>
  !value ? undefined : value.includes("-----BEGIN ") ? value : readFileSync(resolve(root, value), "utf8")

/** A GitHub Actions job with an OIDC identity (`permissions: id-token: write`). A
 * developer's or agent's machine is never one, even with the signing key. */
export const trustedRunner = (env: NodeJS.ProcessEnv): boolean =>
  env.GITHUB_ACTIONS === "true" && !!env.ACTIONS_ID_TOKEN_REQUEST_URL && !!env.ACTIONS_ID_TOKEN_REQUEST_TOKEN

/**
 * Signed input evidence for checks, with no project code: set
 * `EFFECT_CI_CHECK_PUBLIC_KEY` to verify, and `EFFECT_CI_CHECK_PRIVATE_KEY` on a
 * trusted runner to also sign passing runs. Each is a PEM or a path to one.
 * Evidence lives in the project's `refs/notes/effect-ci-inputs`.
 */
export const environmentCheckCache = (root: string, env: NodeJS.ProcessEnv = process.env): CheckCache | undefined => {
  const publicKey = pem(root, env.EFFECT_CI_CHECK_PUBLIC_KEY)
  if (!publicKey) return undefined
  if (env.EFFECT_CI_CHECK_PRIVATE_KEY && !trustedRunner(env))
    process.stderr.write("effect-ci: EFFECT_CI_CHECK_PRIVATE_KEY is ignored: only a trusted runner (GitHub Actions with id-token: write) signs check evidence\n")
  const privateKey = trustedRunner(env) ? pem(root, env.EFFECT_CI_CHECK_PRIVATE_KEY) : undefined
  return inputEvidenceCheckCache({ cwd: root, publicKey, ...(privateKey ? { privateKey } : {}) })
}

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
 * evidence of its own passing checks. The host reads the file after
 * the run passes and signs a receipt for each line (agent `host-run:<run>`). */
export const recordHostEvidence = (path: string | undefined): void => { hostEvidence = path || undefined }

/**
 * Host-side reuse, inside the host's container: a check is `verified`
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
      if (!writesNothing(entry.evidence)) {
        yield* Effect.logWarning(`${request.stepId}: the receipt for ${entry.agent} (${entry.issuedAt}) wrote files: Vite+ restores them from its cache`)
        continue
      }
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

/** The steps the host says already passed in this run, on this commit (EFFECT_CI_PASSED_STEPS). */
export interface PassedSteps {
  readonly commit: string
  readonly steps: ReadonlyArray<string>
}
let passed: PassedSteps | undefined

/** Called by the container entrypoint only, before any project code runs. Anything malformed is no evidence. */
export const passedSteps = (value: string | undefined): PassedSteps | undefined => {
  try {
    const { commit, steps } = JSON.parse(value ?? "") as { readonly commit?: unknown; readonly steps?: unknown }
    return typeof commit === "string" && /^[a-f0-9]{40}$/.test(commit) && Array.isArray(steps) && steps.every(step => typeof step === "string")
      ? { commit, steps } : undefined
  } catch {
    return undefined
  }
}
export const loadPassedSteps = (value: string | undefined): void => { passed = passedSteps(value) }

/** Whether `cwd`'s repository is `commit` with nothing changed or added: the tree the host's evidence is for. */
const unchangedCheckout = (cwd: string, commit: string): boolean => {
  const git = (...args: ReadonlyArray<string>) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim()
  try {
    return git("rev-parse", "HEAD") === commit &&
      git("status", "--porcelain", "--untracked-files=all", "--", ":/", ":(top,exclude,glob)**/.effect-ci/**") === ""
  } catch {
    return false
  }
}

/** A step that passed in this run is not run again on the same tree. It never becomes a receipt:
 * the evidence is this process's alone, and `record` is `next`'s. */
export const passedStepsCheckCache = (evidence: PassedSteps, next?: CheckCache): CheckCache => ({
  lookup: request => Effect.gen(function* () {
    if (evidence.steps.includes(request.stepId) && request.workspace.kind === "local") {
      if (unchangedCheckout(request.workspace.cwd, evidence.commit)) {
        yield* Effect.logInfo("passed in this run already, not run again")
        return true
      }
      yield* Effect.logWarning(`${request.stepId}: passed in this run, but the checkout changed since: running it`)
    }
    return next ? yield* next.lookup(request) : false
  }),
  record: (request, result) => next ? next.record(request, result) : Effect.void,
})

/** The host's cache in its own container: reuse what it vouched for, and report new passes. */
export const hostTrustedCheckCache = (): CheckCache | undefined => {
  const receipts = trusted.length || hostEvidence ? trustedEvidenceCheckCache(trusted, hostEvidence) : undefined
  return passed ? passedStepsCheckCache(passed, receipts) : receipts
}
