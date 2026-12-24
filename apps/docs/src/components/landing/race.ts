// What every timeline of a run shares: its parts' names and colours, and the words for a part.
/** Only a preview may show what still waits for a result. */
export const preview = process.env.DOCS_PREVIEW === "1"

/** The named parts of a run, one after the other: the look and names of the December 9 replay. */
export const phases = { push: "Push", wait: "Start", setup: "Set up", install: "Install", checks: "Checks", wrapup: "Report" } as const
export type Phase = { key: keyof typeof phases; start: number; end: number; note: string }
/** What a pill says when you point at it: "Start: waits for a machine, 7 s". */
export const tip = (key: Phase["key"], what: string, seconds: number) => {
  const time = `${+(seconds < 10 ? seconds.toFixed(1) : Math.round(seconds))} s`, said = what && what[0]!.toLowerCase() + what.slice(1)
  return `${phases[key]}: ${said ? `${said}, ` : ""}${seconds < .05 ? "no time" : time}`
}

/** A share in the words the page uses: a plain fraction when it is one. */
export const share = (part: number) => {
  if (!Number.isFinite(part)) throw new Error("A share of the compute has no number")
  return ([["⅛", 1 / 8], ["⅙", 1 / 6], ["⅕", 1 / 5], ["¼", 1 / 4], ["⅓", 1 / 3], ["½", 1 / 2]] as const).find(([, of]) => Math.abs(part - of) < 0.01)?.[0] ?? `${Math.round(part * 100)}%`
}
