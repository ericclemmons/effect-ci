// The examples table's data: src/data/examples-table.json, written by the measuring script, one run
// a side. Everything the table says is calculated from its rows here; nothing is typed by hand.
import data from "../../data/examples-table.json"
import type { Phase } from "./race"
type Span = { group: string; phase: string; kind: string; from: number; to: number }
type Measured = { status: string; seconds: number; timeline: Span[] }
export type Row = {
  name: string; proves: string; notes?: string[]; missing?: string[]
  /** The whole pull request: open, source change, README, squash merge, from the push on both sides. */
  whole?: { github: { seconds: number }; effectCi: { seconds: number } }
  shown?: { change: string; note?: string; timesFaster?: number; cheaperPercent?: number[]
    github?: Measured & { link: string; date: string; machineSeconds: number; billedMinutes: number; dollars: number; jobs: { name: string; seconds: number }[] }
    effectCi?: Measured & { version: string; date: string; containerSeconds: number; dollarsLow: number; dollarsHigh: number } }
}
type Done = Row & { shown: Required<Pick<NonNullable<Row["shown"]>, "github" | "effectCi" | "timesFaster">> & NonNullable<Row["shown"]> }
const all = data.rows as Row[]
export const rows = all.filter((row): row is Done => row.shown?.timesFaster !== undefined)
/** Examples without a row, with the reason: a run that failed or is missing, then those with nothing to compare. */
export const left = [
  ...all.filter(row => row.shown?.timesFaster === undefined).map(row => {
    const failed = (["github", "effectCi"] as const).find(side => row.shown?.[side] && row.shown[side]!.status !== "passed")
    return { name: row.name, reason: failed ? `Its run on ${failed === "github" ? "GitHub Actions" : "Effect CI"} didn't pass` : "Not measured on both sides yet" }
  }),
  ...((data as { planned?: { name: string }[] }).planned ?? []).map(({ name }) => ({ name, reason: "Not measured yet" })),
  ...data.notComparable,
]
/** How the two sides compare, in words that also work when GitHub Actions is faster. */
export const compared = ({ github, effectCi }: { github: { seconds: number }; effectCi: { seconds: number } }) => {
  const ours = effectCi.seconds <= github.seconds
  return { ours, text: `${(ours ? github.seconds / effectCi.seconds : effectCi.seconds / github.seconds).toFixed(1)}× ${ours ? "faster" : "slower"}` }
}
type Pair = Parameters<typeof compared>[0]
const summed = (pairs: Pair[]) => {
  const times = pairs.map(each => each.github.seconds / each.effectCi.seconds).sort((a, b) => a - b), half = times.length >> 1
  const say = (ratio: number) => compared({ github: { seconds: ratio }, effectCi: { seconds: 1 } }).text
  const median = times.length % 2 ? times[half]! : (times[half - 1]! + times[half]!) / 2
  return { ratio: median, median: say(median), best: say(times.at(-1)!), worst: say(times[0]!) }
}
export const change = summed(rows.map(row => row.shown))
/** Over the whole pull requests, once every row has one. The hero then takes its number from here. */
const wholes = rows.flatMap(row => row.whole ?? [])
export const whole = wholes.length === rows.length ? summed(wholes) : undefined
const key = (side: "github" | "effectCi", span: Span): Phase["key"] =>
  /^Saves|^Uploads/.test(span.phase) ? "wrapup" : /^Takes in/.test(span.phase) ? "push"
  : side === "effectCi" && span.kind === "other" ? "wait" : /^Sets up pnpm/.test(span.phase) || span.kind === "install" ? "install"
  : span.kind === "machine" || /^Downloads/.test(span.phase) ? "setup" : "checks"
/** A timeline's lanes: one per check, and one for what the push itself does before and after them. */
export const lanes = (side: "github" | "effectCi", { timeline }: Measured) =>
  [...new Set(timeline.map(span => span.group === "Then" ? "" : span.group))].sort((a, b) => Number(a !== "") - Number(b !== "") || a.localeCompare(b)).map(group => ({
    name: group || "push", spans: timeline.filter(span => (span.group === "Then" ? "" : span.group) === group).map(span => ({ ...span, key: key(side, span) })),
  }))
