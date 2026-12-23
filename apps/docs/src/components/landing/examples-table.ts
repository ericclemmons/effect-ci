// The use-case table's data: src/data/use-cases.json, written by the measuring script, one run a side.
// It is about what the reader does, never an example's name (Eric, 2026-12-23: "here's these very common
// use cases ... this is why it's faster, and how much faster, and how much cheaper").
import data from "../../data/use-cases.json"
import { share, type Phase } from "./race"
type Span = { group: string; phase: string; kind: string; from: number; to: number }
type Measured = { status: string; seconds: number; machineSeconds: number; timeline: Span[]; dollars?: number; dollarsLow?: number; dollarsHigh?: number }
type Pair = { github?: Measured & { link?: string }; effectCi?: Measured & { version: string; date?: string }; timesFaster?: number; cheaper?: { percentLow: number; percentHigh?: number } }
export type Case = Pair & { id: string; title: string; why: string; docs: string; change: string; status: string; note?: string
  whole?: { github?: { seconds: number }; effectCi?: { seconds: number }; timesFaster?: number; cheaper?: { percentLow: number; percentHigh?: number } }; steps?: Record<string, Pair> }
const groups = data.groups as unknown as { id: string; title: string; line: string; rows: Case[] }[]
// Only final data may be shown: every row measured, all on one release of ours.
const all = groups.flatMap(({ rows }) => rows), versions = [...new Set(all.map(row => row.effectCi?.version))]
if (!data.final || versions.length !== 1 || !versions[0] || all.some(row => row.status !== "measured" || row.github?.status !== "passed" || row.effectCi?.status !== "passed"))
  throw new Error(`src/data/use-cases.json isn't final, or mixes releases (${versions.join(", ")})`)
export const useCases = groups, version = versions[0]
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
/** Every push of the apps' whole pull requests. */
export const pushes = all.flatMap(row => row.whole ? Object.entries(row.steps ?? {}).map(([id, step]) => ({ app: row.title, id, github: step.github!, effectCi: step.effectCi! })) : [])
const machines = (side: "github" | "effectCi") => pushes.reduce((total, push) => total + push[side].machineSeconds, 0)
// Rounded down once, so the hero, the price and the table say the same.
const down = (n: number) => Math.floor(n * 10) / 10
/** The typical whole pull request over the apps. */
export const whole = {
  apps: data.summary.apps, ratio: down(data.summary.whole.median), worst: down(data.summary.whole.worst), best: down(data.summary.whole.best), cheaper: data.summary.cheaperPercent,
  // The machines' time, ours as a share of GitHub's: 4 vCPU on both sides.
  compute: share(machines("effectCi") / machines("github")),
}
if (!(whole.ratio > 1) || !(whole.cheaper > 0)) throw new Error("src/data/use-cases.json doesn't give the hero its numbers")
/** The pushes in which GitHub Actions was faster: the small print names them. */
export const slower = pushes.filter(({ github, effectCi }) => github.seconds < effectCi.seconds)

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
