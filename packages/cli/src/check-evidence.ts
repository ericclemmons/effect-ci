import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import type { CheckCache } from "@effect-ci-testbed/ci"
import { inputEvidenceCheckCache } from "@effect-ci-testbed/ci/input-evidence"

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
