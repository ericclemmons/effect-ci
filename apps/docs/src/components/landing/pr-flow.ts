// Typical PR Flow (Eric, 2026-12-24): add a feature, change a file no check reads, update the feature, land it. The same app and
// commits on both sides, one run each, from src/data/pr-flow: every second is the recording's, git's upload and `ci merge`'s own
// work included. The pauses are the same on both sides: the next command comes when the push before it is through, but for the
// third, which comes as soon after the second as it did on ours (GitHub's runs had a machine each, so none waited for another). The
// tenth of a second our terminal took to type the next command is in ours only.
// A push's own time counts as in the examples table: from its arrival to the last result. Commit messages are shortened.
import type { GitHubRun } from "./GitHubRuns.astro"
import type { Line, Row, Side } from "./Replay.astro"
import type { Phase } from "./race"
type Recorded = { name: string; kind: string; job?: string; start: number; end: number; queued?: number; how: string; detail?: string }
/** Its rows and `total` count from the moment the push arrived, after its `upload`. */
type Push = { label: string; sha: string; upload: number; total: number; rows: Recorded[]; run?: { link: string }; /** What was typed on our side, and the CI time it printed. */ command?: string; ci?: number; /** Of `total`, what `ci merge` did on the laptop before it pushed: it squashes the branch. */ local?: number }
type Recording = { side: string; format: number; version?: string; date?: string; pullRequest?: string; /** The third push after the second, in seconds. */ pause?: number; /** After the result before it. */ pauses?: Record<string, number>; pushes: Push[] }
const files = import.meta.glob<Recording>("../../data/pr-flow/*.json", { eager: true, import: "default" })
const github = files["../../data/pr-flow/github.json"]!, effectCi = files["../../data/pr-flow/effect-ci.json"]!
for (const { format } of [github, effectCi]) if (format !== 1) throw new Error("src/data/pr-flow has another format")
const messages: Record<string, string> = { "add feature": "Add feature", "update the dashboard": "Update dashboard", "update feature": "Update feature", land: "Add feature" }
/** What the terminal shows for a push: the commit, then the command of the recording, without the remote's name. */
const typed = ({ label, command }: Push) => { const said = `"${messages[label]}"`, sent = command?.replace(/ --to \S+/, "").replace(/ -m .*/, ` -m ${said}`) ?? "git push"
  return [...label === "add feature" ? ["$ git switch -c feature"] : [], ...label === "land" ? [] : [label === "update the dashboard" ? `$ git commit -m ${said} grafana/dashboard.json` : `$ git commit -am ${said}`], `$ ${sent}`] }
const isRun = (check: string, step: string) => step === `Run pnpm ${check}` || step === `Run pnpm run ${check}`
/** The recording's own checks, in the order GitHub's job runs them. */
const steps = github.pushes[0]!.rows.map(({ name }) => name)
const checks = [...new Set(effectCi.pushes.flatMap(push => push.rows.flatMap(({ job }) => job ?? [])))].sort((a, b) => steps.findIndex(step => isRun(a, step)) - steps.findIndex(step => isRun(b, step)))
for (const { label } of [...github.pushes, ...effectCi.pushes]) if (!messages[label]) throw new Error(`src/data/pr-flow: no commit message for the push "${label}"`)
const s = (n: number) => `${n < 10 ? n.toFixed(1) : Math.round(n)}s`
const tenth = (n: number) => Math.round(n * 10) / 10
/** When each push is made, on the side's own clock. `zero` is its arrival, where its recorded times count from; two runs at once lie on two tracks. */
const placed = ({ pushes, pauses }: Recording) => { let next = 0; const made: number[] = [], free = [0, 0]
  return pushes.map((push, i) => {
    const ready = next + (pauses?.[push.label] ?? 0), from = push.label === "update feature" ? made[i - 1]! + Math.min(effectCi.pause!, ready - made[i - 1]!) : ready, zero = tenth(from + push.upload), to = tenth(zero + push.total), track = free[0]! > from ? 1 : 0
    made.push(from); next = to; free[track] = to
    return { ...push, from, zero, to, track }
  }) }
type Placed = ReturnType<typeof placed>[number]
const reused = (push: Placed) => push.rows.filter(row => checks.includes(row.name)).every(row => row.how === "reused")
const parts = (pushes: Placed[], ours: boolean) => pushes.map(push => ({ id: push.label, from: push.from, to: push.to, message: messages[push.label]!, reused: ours && reused(push) }))

/** GitHub: one job, its steps one after the other. What isn't a check is the job's own row; two jobs at once lie on two tracks. */
const theirs = (recording: Recording): Side => {
  const pushes = placed(recording)
  const job = (push: Placed): (Phase & { track?: number })[] => {
    const at = (n: number) => push.zero + n, all = push.rows.find(row => row.kind === "job")!, steps = push.rows.filter(row => row.kind === "step")
    const span = (test: RegExp) => { const found = steps.filter(step => test.test(step.name)); return [Math.min(...found.map(step => step.start)), Math.max(...found.map(step => step.end))] as const }
    const install = span(/pnpm install/), end = Math.max(...steps.filter(step => checks.some(check => isRun(check, step.name))).map(step => step.end))
    return ([["push", -push.upload, all.queued!, "git push, then GitHub creates the run"], ["wait", all.queued!, all.start, "waits for a runner"], ["setup", all.start, install[0], "starts the machine, checks out the code, sets up pnpm and Node"], ["install", ...install, "packages"], ["wrapup", end, push.total, "cleans up the machine"]] as const)
      .filter(([, a, b]) => b > a).map(([key, a, b, note]) => ({ key, start: at(a), end: at(b), note, track: push.track }))
  }
  const rows: Row[] = [{ name: "job", pills: pushes.flatMap(job) }, ...checks.map(check => ({ name: check, pills: pushes.flatMap(push => push.rows.filter(row => isRun(check, row.name)).map(row => ({ key: "checks" as const, start: push.zero + row.start, end: push.zero + row.end, note: `runs ${check}` }))) }))]
  const runs: GitHubRun[] = pushes.map(push => { const all = push.rows.find(row => row.kind === "job")!
    return { title: messages[push.label]!, from: push.zero, to: push.to, jobs: [{ name: "app", from: push.zero + all.start, to: push.zero + all.end, steps: push.rows.filter(row => row.kind === "step" && /^(Set up job|Run )/.test(row.name)).map(row => ({ name: row.name, from: push.zero + row.start, to: push.zero + row.end })) }] } })
  return { total: Math.max(...pushes.map(push => push.to)), rows, runs, lines: [], parts: parts(pushes, false), phases: phases(pushes, rows) }
}
/** What the line under the window says: the newest push's part that is running. */
const phases = (pushes: Placed[], rows: Row[]): Phase[] => {
  const all = rows.flatMap(row => row.pills), edges = [...new Set([...all.flatMap(({ start, end }) => [start, end]), ...pushes.flatMap(({ from, to }) => [from, to])])].sort((a, b) => a - b)
  return edges.slice(0, -1).flatMap((start, i): Phase[] => {
    const end = edges[i + 1]!, now = all.filter(pill => pill.start <= start && pill.end >= end), key = (["checks", "install", "setup", "wait", "push", "wrapup"] as const).find(key => now.some(pill => pill.key === key))
    if (!key || end - start < .05) return []
    const note = [...new Set(now.filter(pill => pill.key === key).map(pill => pill.note))].join(", ")
    return [{ key, start, end, note: key === "checks" ? note.replace(/, runs /g, ", ") : note }]
  })
}
/** Ours: a row per check, each on its own machine; the push's own row is what the host does before them. */
const ours = (recording: Recording): Side => {
  const pushes = placed(recording), keys: Record<string, [Phase["key"], (check: string) => string]> = { wait: ["wait", () => "waits for a machine"], machine: ["setup", () => "Container, code and packages, from the project's image"], install: ["install", () => "packages"], work: ["checks", check => `runs ${check}`] }
  const rows: Row[] = [{ name: "push", pills: pushes.flatMap(push => push.rows.filter(row => row.kind === "push").flatMap(row => { const pushed = push.from + (push.local ?? 0)
      return [...push.local ? [{ key: "push" as const, start: push.from, end: pushed, note: "ci merge squashes the branch on your laptop" }] : [], { key: "push" as const, start: pushed, end: push.zero + row.end, note: "to your host" }] })) },
    ...checks.map(check => ({ name: check, pills: pushes.flatMap(push => push.rows.filter(row => row.job === check && row.how !== "reused" && row.end > row.start && keys[row.kind]).map(row => { const [key, note] = keys[row.kind]!; return { key, start: push.zero + row.start, end: push.zero + row.end, note: note(check) } })),
      bolts: pushes.flatMap(push => push.rows.filter(row => row.job === check && row.how === "reused").map(row => push.zero + row.end)) }))]
  // The third push starts while the second's checks still run, so their lines mix, as they came.
  const lines = pushes.flatMap((push): Line[] => [
    ...typed(push).map((text): Line => ({ text, at: push.from, kind: "cmd" })),
    ...push.rows.filter(row => row.kind === "work").flatMap((row): Line[] => row.how === "reused" ? [{ text: `⚡ ${row.name}: reused, ${row.detail!.split(": ")[1]}`, at: push.zero + row.end, kind: "meta" }]
      : [{ text: `▸ ${row.name}`, at: push.zero + row.start, kind: "group" }, { text: `✓ ${row.name}`, at: push.zero + row.end, kind: "" }]).sort((a, b) => a.at - b.at),
    { text: `✓ passed · push ${push.upload.toFixed(1)}\u00a0s, then CI\u00a0${push.ci!.toFixed(1)}\u00a0s`, at: push.to, kind: "ok" }]).sort((a, b) => a.at - b.at)
  return { total: Math.max(...pushes.map(push => push.to)), rows, lines, parts: parts(pushes, true), phases: phases(pushes, rows) }
}
export const flow = { effect: ours(effectCi), github: theirs(github), version: effectCi.version!, date: effectCi.date!, pullRequest: github.pullRequest!, sha: effectCi.pushes.at(-1)!.sha }
