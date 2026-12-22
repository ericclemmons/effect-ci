import { createHmac, timingSafeEqual } from "node:crypto"
import type { RunSoFar, StepsGave } from "@effect-ci/ci/internal"

/** What a check's steps returned. `sealed`: the texts only a step that takes them gets. */
export interface StepReport { readonly gave: StepsGave; readonly sealed: Readonly<Record<string, string>> }
/** Where a check's CLI writes that, signed with a key that only it gets. */
export interface ReportPlace { readonly path: string; readonly key: string }
export const reportPlace = (path: string): ReportPlace => ({ path, key: `${crypto.randomUUID()}${crypto.randomUUID()}` })

/** What its CLI is told, which takes it out of the environment before any project code runs. `texts`: those it takes. */
export const reportEnvironment = ({ path, key }: ReportPlace, soFar: Pick<RunSoFar, "goals" | "ended">, texts?: Readonly<Record<string, string>>): Record<string, string> => ({
  EFFECT_CI_REPORT: JSON.stringify([path, key]), EFFECT_CI_RUN_SO_FAR: JSON.stringify({ goals: soFar.goals, ended: soFar.ended }), ...(texts ? { EFFECT_CI_TAKEN: JSON.stringify(texts) } : {}) })

/** The report in `text`, or undefined when it's missing, cut off, or another process wrote it. */
export const readReport = (text: string | undefined, { key }: ReportPlace): StepReport | undefined => {
  const at = text?.indexOf("\n") ?? -1
  if (!text || at < 0) return undefined
  const signed = Buffer.from(text.slice(0, at), "hex"), body = text.slice(at + 1), own = createHmac("sha256", key).update(body).digest()
  return signed.length === own.length && timingSafeEqual(signed, own) ? JSON.parse(body) as StepReport : undefined
}
