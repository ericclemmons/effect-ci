import type { CallScript, CallTask } from "@effect-ci/ci/internal"
import type { MachineFacts } from "./machine-facts.ts"

/** Where a call's time is spent. */
export type Where = "mac" | "network" | "worker" | "step.do" | "exec" | "workflow"
/** One operation's time, on the host's clock. Kept in a Workflow step's result, for `--profile`:
 * Cloudflare's spans can't be given a time afterwards, or outlive a restart. */
export interface TimedSpan {
  /** The real call (`git fetch --no-tags`, `artifacts.createToken`), never a value it was given. */
  readonly name: string
  readonly where: Where
  readonly start: number
  readonly end: number
  /** Once for each machine, on the span that measured it. */
  readonly machine?: MachineFacts
  /** The host's install, in its check's launch: only after it the check's own command began. */
  readonly install?: true
  /** What a project's own command runs, its commands' times on the same clock. */
  readonly script?: CallScript
  /** The task of the project's own tool that it was. */
  readonly task?: CallTask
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
  return marks.slice(0, -1).map((mark, index) => ({ where: "exec" as const, name: mark.item, start: end - (last.at - mark.at), end: end - (last.at - marks[index + 1]!.at) }))
}

/** What a command wrote down about itself, its lines whole and not redacted yet, after the time its machine had when the host's clock said `now`. */
export const insideSpans = ([clock, ...lines]: ReadonlyArray<string>, now: number): ReadonlyArray<TimedSpan> => {
  // An image without GNU `date`: its clock is taken for the host's.
  const behind = /^\d{13}$/.test(clock ?? "") ? now - Number(clock) : 0
  return lines.slice(0, 400).flatMap(line => {
    try {
      const [name, start, end, , script, task] = JSON.parse(line) as readonly [unknown, unknown, unknown, unknown?, (CallScript | null)?, CallTask?]
      return typeof name === "string" && typeof start === "number" && typeof end === "number" && start <= end
        ? [{ name, where: "exec" as const, start: start + behind, end: end + behind, ...(typeof task?.id === "string" ? { task } : {}), ...(typeof script?.text === "string" ? { script: { ...script,
          ...(script.parts ? { parts: script.parts.map(part => part.start === undefined || part.end === undefined ? { name: part.name } : { name: part.name, start: part.start + behind, end: part.end + behind }) } : {}) } } : {}) }] : []
    } catch { return [] }
  })
}

/** The line of a project's own command, as the run's output shows it (`$ pnpm run build`): `redact` takes out secrets. */
export const shownLine = (shown: string, redact: (text: string) => string): string => {
  const [first = "", ...more] = redact(shown).trim().split("\n")
  return `$ ${first.slice(0, 200)}${more.length || first.length > 200 ? " …" : ""}`
}

/** What a command runs, without secrets. */
export const shownScript = (script: CallScript, redact: (text: string) => string): CallScript => ({ ...script, text: redact(script.text), ...(script.parts ? { parts: script.parts.map(part => ({ ...part, name: redact(part.name) })) } : {}) })

/** Whether the command is the host's install. Only its check's end says whether it installed, or the image had it all. */
export const hostInstall = (command: string): boolean => command.startsWith("# effect-ci install\n")

/** The real line of a command the host itself wrote, without what it puts around it. */
export const execLine = (command: string): string | undefined => {
  const own = /^# effect-ci ((?:run|plan)\b[^\n]*)\n/.exec(command)
  if (own) return `ci ${own[1]}`
  // The host's install: its first command, without what the host puts around it (standalone-program.ts projectInstall).
  if (hostInstall(command)) return /\|\| \{ (.+?)(?: && .*)?; exit \$\?; \}/.exec(command)?.[1]
  return /^cat > \/tmp\/effect-ci-trusted-evidence\.json(?= )/.exec(command)?.[0]
}
