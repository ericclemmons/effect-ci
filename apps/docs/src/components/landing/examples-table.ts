// The use-case table's data: src/data/use-cases.json, written by the measuring script, one run a side.
// It is about what the reader does, never an example's name (Eric, 2026-12-23: "here's these very common
// use cases ... this is why it's faster, and how much faster, and how much cheaper").
import data from "../../data/use-cases.json"
import { preview, type Phase } from "./race"
type Span = { group: string; phase: string; kind: string; from: number; to: number }
type Measured = { status: string; seconds: number; timeline: Span[]; billedMinutes?: number }
type Pair = { github?: Measured & { link?: string }; effectCi?: Measured & { version: string; date?: string }; timesFaster?: number; cheaper?: { percentLow: number } }
export type Case = Pair & { id: string; title: string; why: string; docs: string; change: string; status: string; note?: string
  whole?: { github?: { seconds: number }; effectCi?: { seconds: number }; timesFaster?: number; cheaper?: { percentLow: number } }; steps?: Record<string, Pair> }
const groups = data.groups as unknown as { id: string; title: string; line: string; rows: Case[] }[]
const ran = (row: Pair) => row.github?.status === "passed" && row.effectCi?.status === "passed"
/** A preview shows every row; any other build only the measured ones: `earlier run` holds a place, from
 *  older releases and partly without GitHub's wait for a machine. */
export const useCases = groups.map(group => ({ ...group, rows: group.rows.filter(row => preview || row.status === "measured" && ran(row)).map(row => ({ ...row, ran: ran(row) })) }))
  .filter(({ rows }) => rows.length > 0)
export const { rule, costRule } = data
/** Where a row's `docs` leads. */
export const docs: Record<string, string> = {
  packages: "/apps/effect-ci/self-host/#the-workspace-image", reuse: "/walkthrough/#4-automatic-caching", "newer-push": "/examples/supersede-by-inputs/",
  monorepo: "/examples/vite-plus-cache/", turborepo: "/examples/turbo-ci/", parallel: "/examples/workers-deploy/", docker: "/examples/docker-in-docker/",
  "no-ci-file": "/examples/zero-config/", split: "/examples/test-splitting/", "share-files": "/apps/effect-ci/self-host/#the-workspace-image",
}
for (const { rows } of groups) for (const row of rows) if (!docs[row.docs]) throw new Error(`The row "${row.title}" has no docs page: ${row.docs}`)

/** How the two sides compare, in words that also work when GitHub Actions is faster. */
export const compared = (github: number, effectCi: number) => {
  const ours = effectCi <= github, ratio = ours ? github / effectCi : effectCi / github
  // Less than a second is no run at all: a ratio of it says nothing.
  return { ours, text: effectCi < 1 ? "nothing runs" : `${ratio >= 10 ? Math.round(ratio) : ratio.toFixed(1).replace(/\.0$/, "")}× ${ours ? "faster" : "slower"}` }
}
/** The typical whole pull request over the apps, once every row is measured. The hero then takes its number from here. */
// Rounded down once, so the hero and the table say the same.
const typical = (data.summary.whole as { median?: number }).median, median = typical && Math.floor(typical * 10) / 10
if (data.final && !median) throw new Error("The final use-cases.json has no summary.whole.median")
export const whole = data.final && median ? { ratio: median, median: compared(median, 1).text } : undefined

const key = (side: "github" | "effectCi", span: Span): Phase["key"] =>
  /^Waits/.test(span.phase) ? "wait" : /^Saves|^Uploads|^Post |^Complete job/.test(span.phase) ? "wrapup" : /^Takes in|^GitHub creates/.test(span.phase) ? "push"
  : side === "effectCi" && span.kind === "other" ? "wait" : /^Sets up pnpm/.test(span.phase) || span.kind === "install" ? "install"
  : span.kind === "machine" || /^Downloads/.test(span.phase) ? "setup" : "checks"
/** A timeline's lanes: one per check, and one for what the push itself does before and after them. */
export const lanes = (side: "github" | "effectCi", { timeline }: Measured) => {
  const begins = Math.min(...timeline.map(span => span.from))
  const all = side === "github" && begins > 0 ? [{ group: "", phase: "GitHub creates the run", kind: "other", from: 0, to: begins }, ...timeline] : timeline
  return [...new Set(all.map(span => span.group === "Then" ? "" : span.group))].sort((a, b) => Number(a !== "") - Number(b !== "") || a.localeCompare(b)).map(group => ({
    name: group || "push", spans: all.filter(span => (span.group === "Then" ? "" : span.group) === group && span.to > span.from).map(span => ({ ...span, key: key(side, span) })),
  }))
}
