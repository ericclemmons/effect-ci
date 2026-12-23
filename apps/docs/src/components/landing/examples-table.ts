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
// Earlier runs with a bill were timed without GitHub's wait for a machine: they don't follow the table's rule.
const otherRule = (row: Case) => row.status === "earlier run" && row.github?.billedMinutes !== undefined
/** A preview shows every row; any other build only those with a real run on both sides, timed by the rule. */
export const useCases = groups.map(group => ({ ...group, rows: group.rows.filter(row => preview || ran(row) && !otherRule(row)).map(row => ({ ...row, ran: ran(row) })) }))
export const { rule, costRule } = data
/** Where a row's `docs` leads. */
export const docs: Record<string, string> = {
  packages: "/apps/effect-ci/self-host/#the-workspace-image", reuse: "/walkthrough/#4-automatic-caching", "newer-push": "/examples/supersede-by-inputs/",
  monorepo: "/examples/vite-plus-cache/", turborepo: "/examples/turbo-ci/", parallel: "/examples/workers-deploy/", docker: "/examples/docker-in-docker/",
  "no-ci-file": "/examples/zero-config/", split: "/examples/test-splitting/", "share-files": "/examples/snapshot-fanout/",
}
for (const { rows } of groups) for (const row of rows) if (!docs[row.docs]) throw new Error(`The row "${row.title}" has no docs page: ${row.docs}`)

/** How the two sides compare, in words that also work when GitHub Actions is faster. */
export const compared = (github: number, effectCi: number) => {
  const ours = effectCi <= github, ratio = ours ? github / effectCi : effectCi / github
  // Less than a second is no run at all: a ratio of it says nothing.
  return { ours, text: effectCi < 1 ? "nothing runs" : `${ratio >= 10 ? Math.round(ratio) : ratio.toFixed(1).replace(/\.0$/, "")}× ${ours ? "faster" : "slower"}` }
}
/** The median whole pull request over the apps, once each has one. The hero then takes its number from here. */
const apps = groups.find(({ id }) => id === "apps")!.rows, times = apps.flatMap(row => row.whole?.timesFaster ?? []).sort((a, b) => a - b), half = times.length >> 1
const ratio = times.length % 2 ? times[half]! : (times[half - 1]! + times[half]!) / 2
export const whole = data.final && times.length === apps.length ? { ratio, median: compared(ratio, 1).text, apps: apps.length } : undefined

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
