// SSH Into a Failed Check (Eric, 2026-12-23): a check passes on the Mac and fails in CI, because the image has no libraries for a
// browser. The chat is a scene. The commands, what they printed and every second are real: src/data/ssh-story.json, recorded on
// Cloudflare on 2026-12-24, lines left out, none changed; the pauses between the commands are cut. The window's clock is the
// recording's: `pace` ms for each of its seconds.
import type { Turn } from "./Chat.astro"
import type { Line } from "./lines"
import { phases } from "./race"
import type { Lane, Step } from "./Timeline.astro"
import story from "../../data/ssh-story.json"
type Run = keyof typeof story.runs
const { runs, dockerfile } = story
/** The recorded ci.ts with the line that adds the merge queue: when it was recorded, a host always had one. */
const queued = (code: string) => code.replace(/, test\)$/, ", test)\n  .pipe(CI.provide(CI.mergeQueue()))")
export const before = queued(story.before), after = queued(story.after)
export { dockerfile }
export const { source } = story

const pace = 270, gap = 2, order = ["local", "fails", "libraries", "debian", "commit", "passes"] as const
const from = {} as Record<Run, number>
let clock = 1
for (const run of order) { from[run] = clock; clock += runs[run].took + (run === "commit" ? .4 : gap) }
// The shell is a second recording of the same look, with a run of its own: it starts when the agent's does.
from.shell = from.libraries
const max = Math.ceil(clock - gap)
export const end = max * pace
/** A moment of a run, on the window's clock. */
const at = (run: Run, second = 0) => Math.round((from[run] + second) * pace)
const missing = (what: string): never => { throw new Error(`src/data/ssh-story.json has no ${what}`) }
const line = (run: Run, part: string) => runs[run].lines.find(({ text }) => text.includes(part)) ?? missing(`"${part}" in ${run}`)
const over = (run: Run) => at(run, runs[run].took)
const typed = (run: Run) => `$ ${runs[run].command.map(word => word.includes(" ") ? `"${word}"` : word).join(" ")}`

const lacks = runs.libraries.lines.filter(({ text }) => text.endsWith("=> not found")).length
const found = "libglib-2.0.so.0 => not found", edit = over("debian") + 300
export const steps = [
  { at: 0, title: "It Passes on Your Mac", text: "The test draws a poster." },
  { at: at("fails"), title: "It Fails in CI", text: "The browser doesn't start." },
  { at: at("libraries"), title: "Go Inside", text: "Only this check runs again." },
  { at: at("libraries", line("libraries", found).at), title: "Find the Cause", text: `The image lacks ${lacks} libraries.` },
  { at: at("commit"), title: "Fix the Image", text: "Push, and the check passes." },
]
const added = after.split("\n").find(text => !before.includes(text))!
export const fixed = { at: edit, line: added }

const says = (run: Run, part: string, more: { mark?: boolean; short?: string } = {}): Line => { const { at: second, text } = line(run, part); return { text, at: at(run, second), ...more } }
const command = (run: Run): Line => ({ text: typed(run), at: at(run) })
const printed = (run: Run, part: string) => line(run, part).text.trim()
export const chat: Turn[] = [
  { at: 0, who: "you", text: "Draw our poster as a PNG." },
  { at: at("local"), who: "tool", text: typed("local") },
  { at: over("local"), who: "tool", tone: "ok", text: "✓ test" },
  { at: at("fails"), who: "tool", text: typed("fails") },
  { at: at("fails", line("fails", "× test: failed").at), who: "tool", tone: "err", text: "× test: failed" },
  { at: over("fails"), who: "agent", text: "It passes on your Mac, so the code isn't it. I'll look inside its machine." },
  { at: at("libraries"), who: "tool", text: typed("libraries") },
  { at: at("libraries", line("libraries", found).at), who: "tool", tone: "err", text: printed("libraries", found), more: `… ${lacks - 1} more` },
  { at: at("debian"), who: "tool", text: typed("debian") },
  { at: over("debian"), who: "agent", text: `The image lacks ${lacks} libraries the browser needs. I'm adding them.` },
  { at: edit + 300, who: "edit", text: "ci.ts", diff: [`+${added.trim()}`] },
  { at: edit + 300, who: "edit", text: "Dockerfile", diff: dockerfile.split("\n").map(text => `+${text.trim()}`) },
  { at: at("passes"), who: "tool", text: typed("passes") },
  { at: over("passes"), who: "tool", tone: "ok", text: "✓ checks passed" },
]

const first: Line[] = [
  command("local"), says("local", "✓ test"),
  command("fails"), says("fails", "× test: failed"), says("fails", "error while loading"), says("fails", "look inside:", { mark: true }),
]
const last: Line[] = [command("commit"), says("commit", "[posters"), command("passes"), says("passes", "checks passed", { mark: true })]
const libraries = [found, "libnss3.so =>", "libX11.so.6 =>", "libgbm.so.1 =>", "libasound.so.2 =>"]
/** Five of them, and how many more: that line is ours, not output. */
const inside = (run: "libraries" | "shell"): Line[] => [...libraries.map((part, i) => says(run, part, { mark: !i })),
  { text: `  … ${lacks - libraries.length} more`, at: at(run, line(run, libraries.at(-1)!).at), kind: "dim" }]
/** You, in a shell. */
export const human: Line[] = [...first,
  command("shell"), says("shell", "test of"), says("shell", "error while loading"), says("shell", "You're in its machine"),
  says("shell", "$ ldd"), ...inside("shell"), says("shell", "$ head"), says("shell", "PRETTY_NAME"), says("shell", "$ exit"), ...last]
/** Your agent, one command at a time. */
export const agent: Line[] = [...first,
  command("libraries"), says("libraries", "test of"), says("libraries", "error while loading"), says("libraries", "In its machine"), ...inside("libraries"),
  command("debian"), says("debian", "test of"), says("debian", "PRETTY_NAME"), ...last]

/** What each part of a pill's name says after the phase's own. */
const words = { ...phases, inside: "Inside" }
type Part = [phase: Step["phase"], note: string, start: number, end: number, failed?: boolean]
const lane = (name: string, ...all: [Run, Part[]][]): Lane => ({ name, steps: all.flatMap(([run, parts]) => parts.map(([phase, note, start, end, failed]) => (
  { label: `${words[phase]}: ${note}, ${(end - start).toFixed(1)} s${failed ? ", failed" : ""}`, start: from[run] + start, end: from[run] + end, phase, ...(failed ? { cancelled: true } : {}) }))) })
const { parts } = story, part = (run: Run) => (parts as unknown as Record<string, Part[]>)[`${run}Parts`]!
export const timeline = { max, ms: pace, marks: [{ at: from.libraries + line("libraries", "In its machine").at, label: "You're inside" }],
  lanes: [lane("ci run test", ["local", part("local")]), lane("ci push", ["fails", part("fails")], ["passes", part("passes")]), lane("ci ssh test", ["libraries", part("libraries")], ["debian", part("debian")])] }
export const legend = (["push", "wait", "setup", "install", "checks", "inside", "wrapup"] as const).filter(phase => timeline.lanes.some(({ steps }) => steps.some(step => step.phase === phase))).map(phase => ({ phase, name: words[phase] }))
