// From a recording of a local host (src/data/protected-main.json): a feature that `main` refuses, saved on a branch, fixed there and
// squashed into `main`. The build stops when a line isn't there. On the left the push's own seconds, as recorded.
import recording from "../../data/protected-main.json"
import type { Line } from "./lines"
type Entry = { run?: string; output?: string[]; at?: number[] }
const runs = (recording.scenes[0]!.entries as Entry[]).filter(entry => entry.run)
let next = 0
// Commands are used in the order they ran.
const fix = (at: number, command: string, parts: string[] = [], { wait = 900, step = 160, mark = [] as string[] } = {}): Line[] => {
  const i = runs.findIndex((entry, i) => i >= next && entry.run === command), entry = runs[i]
  if (!entry) throw new Error(`src/data/protected-main.json has no "${command}" here`)
  next = i + 1
  return [{ text: `$ ${command}`, at }, ...parts.map((part, i) => {
    const n = entry.output!.findIndex(line => line.includes(part))
    if (n < 0) throw new Error(`"${command}" has no line with "${part}"`)
    return { text: entry.output![n]!.replace(/,$/, ""), at: at + wait + i * step, mark: mark.includes(part), t: command.startsWith("git push") ? entry.at![n]! / 1000 : undefined }
  })]
}
const blank = (at: number): Line => ({ text: "", at })
const failed = ["✓ lint", "× test", "actual: 'Hi, Ada!'", "expected: 'Hello, Ada!'"]
/** What the graph draws, in step with the terminal. */
export const fixAt = { push: 900, refused: 3300, branch: 6000, pushed: 7600, saved: 9100, fix: 11400, fixed: 12300, green: 14700, squash: 17000, squashed: 18600, lands: 21600, end: 23000 }
const at = fixAt
export const fixLines: Line[] = [
  ...fix(0, 'git commit -am "feat: Greet by name"'),
  ...fix(at.push, "git push origin main", [...failed, "main was not updated", "! [remote rejected]"], { wait: 1300, step: 220, mark: ["! [remote rejected]"] }),
  blank(at.branch - 100), ...fix(at.branch, "git switch -c greet-by-name"),
  ...fix(at.branch + 800, "git push -u origin greet-by-name", ["⚡ lint", ...failed.slice(1), "is stored all the same"], { wait: 1400, step: 220, mark: ["is stored all the same"] }),
  blank(at.fix - 100), ...fix(at.fix, 'git commit -am "fix: Say hello again"'),
  ...fix(at.fixed, "git push", ["⚡ test", "✓ lint", "✓ build", "checks passed"], { wait: 1500, step: 300 }),
  blank(at.squash - 100), ...fix(at.squash, "git switch -C main origin/main"), ...fix(at.squash + 500, "git merge --squash greet-by-name"), ...fix(at.squash + 1000, 'git commit -m "feat: Greet by name"'),
  ...fix(at.squashed, "git push origin main", ["⚡ lint", "⚡ test", "⚡ build", "✓ main →"], { wait: 1300, step: 330, mark: ["✓ main →"] }),
]
