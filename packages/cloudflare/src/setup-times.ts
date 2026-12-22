import type { MachineFacts } from "./machine-facts.ts"

/** One operation's time, on the host's clock. Kept in a Workflow step's result, for `--profile`:
 * Cloudflare's spans can't be given a time afterwards, or outlive a restart. */
export interface TimedSpan {
  readonly name: string
  readonly start: number
  readonly end: number
  /** Once for each machine, on the span that measured it. */
  readonly machine?: MachineFacts
}

/** Between the items of a setup script: says which one starts now. An image without GNU `date` says nothing. */
export const setupMark = (item: string) => `date '+effect-ci-setup %s%3N ${item}' 2>/dev/null | grep -E '^effect-ci-setup [0-9]+ ' || true`
const setupDone = "done"
/** `items` as one script that says when each starts. */
export const timedSetup = (items: ReadonlyArray<readonly [item: string, script: string]>): string =>
  [...items.flatMap(([item, script]) => [setupMark(item), script]), setupMark(setupDone)].join("\n")

/** Each item's time, from what a `timedSetup` that ended at `end` printed. The machine's clock may differ from the host's: only its differences count. */
export const setupSpans = (stdout: string, end: number): ReadonlyArray<TimedSpan> => {
  const marks = [...stdout.matchAll(/^effect-ci-setup (\d+) (.+)$/gm)].map(match => ({ at: Number(match[1]), item: match[2]! }))
  const last = marks.at(-1)
  if (last?.item !== setupDone) return []
  return marks.slice(0, -1).map((mark, index) => ({ name: `setup: ${mark.item}`, start: end - (last.at - mark.at), end: end - (last.at - marks[index + 1]!.at) }))
}
