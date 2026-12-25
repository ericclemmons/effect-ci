// The lead demo: one change, from "add a route" to deployed. The chat is a scene written for the page. The commands, the diffs, what they
// printed and every time are real: one run of a small Worker project against an effect-ci host on a laptop
// (src/data/agent-story.json, recorded 2026-12-23), lines left out, none changed. `at` paces the replay; `t` is the recorded time.
import type { Turn } from "./Chat.astro"
import { spent, type Line } from "./lines"
import story from "../../data/agent-story.json"
type Entry = { cwd: string; run?: string; edit?: string; took?: number; output?: string[]; at?: number[]; checks?: Record<string, number[]>; diff?: string[] }
const entries: Entry[] = story.scenes.flatMap(({ entries }) => entries as Entry[])
const missing = (what: string): never => { throw new Error(`src/data/agent-story.json has no ${what}`) }
const ran = (command: string, nth = 0) => entries.filter(({ run }) => run?.startsWith(command))[nth] ?? missing(command)
const real = (entry: Entry, part: string) => entry.output!.find(line => line.includes(part)) ?? missing(`"${part}" in ${entry.run}`)
/** When a command started, on the recording's own clock: the commands before it, one after the other. Nobody's thinking or typing counts. */
const began = (entry: Entry) => entries.slice(0, entries.indexOf(entry)).reduce((sum, { took = 0 }) => sum + took, 0)
const edited = (file: string, nth = 0) => { const { edit, diff } = entries.filter(({ edit }) => edit === file)[nth] ?? missing(file)
  return { who: "edit" as const, text: edit!, diff: diff!.filter(line => /^(\+(?!\+\+)|-(?!--))./.test(line)) } }
const tree = ran("git worktree add"), cd = ran("cd "), test = ran("ci run test"), lint = ran("ci run lint"), commit = ran("git commit"), branch = ran("git push -u"),
  refused = ran("git push origin time-route:main"), pull = ran("git pull --rebase"), rebased = ran("git add"), again = ran("git push --force-with-lease"), lands = ran("git push origin time-route:main", 1), approve = ran("ci approve")
const landed = /main → (\w+)/.exec(real(lands, "✓ main →"))![1]!
const checks = ["lint", "typecheck", "test", "build"] as const
for (const push of [again, lands]) for (const check of checks) real(push, `⚡ ${check}: reused`)

/** When the card comes up, when the pointer presses Approve, and when everything is over. */
export const ask = 34500, press = 38500, end = 43500
const start = { local: 5600, lint: 8400, branch: 12000, merge: 19200, refused: 20600, again: 27000, lands: 30000, approve: press + 600, deployed: press + 2800 }
export const steps = [
  { at: 0, title: "Its Own Worktree", text: "The agent builds your feature." },
  { at: start.local, title: "Checks Before the Push", text: "`ci run` works on your laptop, too." },
  { at: start.branch - 900, title: "Push the Branch", text: "Your host runs the checks and records their outputs." },
  { at: start.merge - 1100, title: "A Conflict", text: "It can't reach `main`. The agent rebases." },
  { at: start.again, title: "Landed on `main`", text: "Inputs unchanged, outputs reused ⚡" },
  { at: ask, title: "You Say Yes", text: "And it's deployed." },
]
export const chat: Turn[] = [
  { at: 0, who: "you", text: "Add a /time route to my Worker." },
  { at: 900, who: "tool", text: `$ ${tree.run}` },
  { at: 2200, ...edited("src/index.ts") },
  { at: 3400, ...edited("README.md") },
  { at: 4400, ...edited("test/worker.test.ts") },
  { at: start.local, who: "tool", text: `$ ${test.run}` }, { at: 7700, who: "tool", tone: "ok", text: "✓ test" },
  { at: start.lint, who: "tool", text: `$ ${lint.run}` }, { at: 9900, who: "tool", tone: "ok", text: "✓ lint" },
  { at: start.branch, who: "tool", text: `$ ${branch.run}` },
  { at: 16000, who: "tool", tone: "ok", text: "✓ checks passed" },
  { at: 16800, who: "agent", text: "Done: it's on the branch time-route, and all checks pass." },
  { at: start.merge - 1100, who: "you", text: "Ship it." },
  { at: start.merge, who: "tool", text: `$ ${refused.run}` },
  { at: start.refused, who: "tool", tone: "err", text: "✗ conflicts with main in README.md" },
  { at: 21800, who: "agent", text: "Someone else listed a route in the same place. I'll rebase and keep both." },
  { at: 24400, ...edited("README.md", 1) },
  { at: start.again, who: "tool", text: `$ ${again.run}` },
  { at: 28700, who: "tool", tone: "reused", text: "⚡ all 4 checks reused" },
  { at: start.lands, who: "tool", text: `$ ${lands.run}` },
  { at: 32400, who: "tool", tone: "ok", text: `✓ main → ${landed}` },
  { at: 33300, who: "agent", text: "It's on main. The deploy waits for you." },
  { at: ask, who: "ask", title: /requested: (.*)/.exec(real(lands, "Approval requested"))![1]!, what: "Add a /time route", where: `my-worker, commit ${landed}`, press },
  { at: start.approve, who: "tool", text: `$ ${approve.run}`, on: "yes" },
  { at: press + 3200, who: "agent", text: "Deployed.", on: "yes" },
]
const shown = (entry: Entry, part: string, at: number, more: { mark?: true; kind?: "err" | "ask"; on?: "yes"; untimed?: true } = {}): Line => {
  const text = real(entry, part), { untimed, ...rest } = more
  return { text, at, ...(untimed ? {} : { t: began(entry) + entry.at![entry.output!.indexOf(text)]! }), ...rest } }
/** A command and the lines of it that are shown. */
const printed = (entry: Entry, at: number, lines: Array<[part: string, at: number, more?: Parameters<typeof shown>[3]]> = [], more: { on?: "yes" } = {}): Line[] =>
  [{ text: `$ ${entry.run}`, at, t: began(entry), ...more }, ...lines.map(([part, at, own]) => shown(entry, part, at, { ...own, ...more }))]
const blank = (at: number, more = {}): Line => ({ text: "", at, ...more })
/** A push's checks end in the order they were recorded, paced from `at` by `pace` ms a second. */
const ends = (entry: Entry, at: number, pace: number) => Object.fromEntries(checks.map(check => [check, at + (entry.checks![check]![1]! - Math.min(...checks.map(name => entry.checks![name]![0]!))) * pace]))
const longest = Math.max(...checks.map(check => branch.checks![check]![1]!)) - Math.min(...checks.map(check => branch.checks![check]![0]!))
const done = { branch: ends(branch, start.branch + 900, 2700 / longest), again: Object.fromEntries(checks.map((check, i) => [check, start.again + 800 + i * 200])), lands: Object.fromEntries(checks.map((check, i) => [check, start.lands + 700 + i * 200])) }
const reused = (entry: Entry, at: Record<string, number>) => checks.map(check => [`⚡ ${check}: reused`, at[check]!, { mark: true }] as [string, number, { mark: true }])
export const terminal: Line[] = [
  ...printed(tree, 900, [["Preparing worktree", 1200]]),
  ...printed(cd, 1700),
  blank(start.local),
  ...printed(test, start.local, [["✓ install", 6700], ["✓ test", 7600]]),
  ...printed(lint, start.lint, [["⚡ install", 9100], ["✓ lint", 9800]]),
  blank(start.branch - 900),
  ...printed(commit, start.branch - 900),
  ...printed(branch, start.branch, [...checks.toSorted((a, b) => done.branch[a]! - done.branch[b]!).map(check => [`✓ ${check}: ran`, done.branch[check]!] as [string, number]), ["checks passed", 16000]]),
  blank(start.merge),
  ...printed(refused, start.merge, [["✗", start.refused], ["! [remote rejected]", start.refused + 100]]),
  ...printed(pull, 23000, [["CONFLICT", 23500]]),
  ...printed(rebased, 25700, [["Successfully", 26200]]),
  blank(start.again),
  ...printed(again, start.again, [...reused(again, done.again), ["checks passed", 28700]]),
  blank(start.lands),
  ...printed(lands, start.lands, [["queued for main", start.lands + 400], ...reused(lands, done.lands), ["✓ main →", 32300], ["Approval requested", 33300, { kind: "ask" }], ["🤖", 33300], ["Only after their yes", 33300]]),
  blank(start.approve - 100, { on: "yes" }),
  // The recording's deploy is a stand-in (nothing was deployed), so its lines carry no time.
  ...printed(approve, start.approve, [["Approved:", start.approve + 800], ["✓ deploy", start.deployed, { untimed: true }], ["checks passed", start.deployed + 200, { untimed: true }]], { on: "yes" }),
  { text: `$ ${approve.run!.replace("approve", "reject")}`, at: start.approve, on: "no" },
]

/** The plan over the terminal: each box's runs. From `from` it runs, at `at` it is done, and at `until` a new push resets it. */
export type Run = { from: number; at: number; until?: number; state: "ran" | "reused" | "no" | "asks"; time?: string; on?: "yes" | "no" }
const took = (entry: Entry, check: string) => { const [from, to] = entry.checks![check]!; return spent(to! - from!) }
const locally = (entry: Entry, name: string) => /([\d.]+s)$/.exec(real(entry, `✓ ${name}`))![1]!
const local: Partial<Record<string, Run>> = { test: { from: 6900, at: 7600, until: start.branch, state: "ran", time: locally(test, "test") }, lint: { from: 9100, at: 9800, until: start.branch, state: "ran", time: locally(lint, "lint") } }
export type Box = { name: string; runs: Run[]; person?: true }
export const boxes: Box[] = [
  ...checks.map(name => ({ name, runs: [...local[name] ? [local[name]] : [],
    { from: start.branch + 900, at: done.branch[name]!, until: start.again, state: "ran" as const, time: took(branch, name) },
    { from: start.again + 500, at: done.again[name]!, until: start.lands, state: "reused" as const, time: took(again, name) },
    { from: start.lands + 400, at: done.lands[name]!, state: "reused" as const, time: took(lands, name) }] })),
  { name: "main", runs: [{ from: start.merge + 400, at: start.refused, until: start.lands, state: "no" }, { from: 31400, at: 32300, state: "ran", time: `${/\(([\d.]+) s\)/.exec(real(lands, "✓ main →"))![1]!}s` }] },
  { name: "Deploy?", person: true, runs: [{ from: 33300, at: press, state: "ran", on: "yes" }, { from: 33300, at: press, state: "no", on: "no" }] },
  { name: "deploy", runs: [{ from: start.approve + 800, at: start.deployed, state: "ran", on: "yes" }] },
]
/** Whose checks the boxes show, and since when. */
export const places = [{ at: 0, name: "Your laptop" }, { at: start.branch, name: "Your branch" }, { at: start.lands, name: "main" }]
