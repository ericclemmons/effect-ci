// A new commit restarts only the checks it affects: one local `ci run -v` of the page's app
// (effect-ci 0.1.307, 2026-12-22, lines left out). Commit 5821248 changes src/; two more land
// while test runs, and each changes only test/. Real seconds.
import type { Line } from "./lines"
import type { Lane } from "./Timeline.astro"
const at = (seconds: number, text: string, mark = false): Line => ({ text, at: seconds * 1000, mark })
export const ours: Line[] = [
  at(0, "$ ci run -v"),
  at(.64, "▸ install  $ pnpm install --frozen-lockfile"),
  at(.72, "✓ install"),
  at(.81, "[lint] cache miss, 'src/greet.ts' changed"),
  at(.89, "[test] cache miss, 'src/greet.ts' changed"),
  at(1.03, "▸ lint  $ pnpm lint"),
  at(1.12, "▸ test  $ pnpm test"),
  at(1.18, "  lint    │ Found 0 warnings and 0 errors."),
  at(1.46, "✓ lint"),
  at(3.42, "[test] pnpm test: superseded by 4ecc4e2: 'test/server.test.ts' changed, cancelled and rerunning on 4ecc4e2", true),
  at(3.44, "▸ test  $ pnpm test"),
  at(6.2, "[test] pnpm test: superseded by 980d185: 'test/server.test.ts' changed, cancelled and rerunning on 980d185", true),
  at(6.22, "▸ test  $ pnpm test"),
  at(9.85, "✓ test"),
  at(9.86, "[build] cache miss, 'src/greet.ts' changed"),
  at(10.05, "▸ build  $ pnpm build"),
  at(10.51, "✓ build"),
]
// The usual way, drawn from the same step times: each commit cancels the run and starts over.
const starts = [0, 3.06, 5.57]
export const usual: Line[] = starts.flatMap((from, i) => {
  const last = i === starts.length - 1
  return [at(from, "$ git push"),
    ...(i ? [at(from + .01, "✗ test: cancelled, a newer commit is waiting", true)] : []),
    at(from + .64, "▸ install"), at(from + 1.03, "▸ lint"), at(from + 1.12, "▸ test"), at(from + 1.46, "✓ lint"),
    ...(last ? [at(10.32, "✓ test"), at(10.51, "▸ build"), at(10.97, "✓ build")] : [])]
})
export const commits = [{ at: 3.06, label: "commit 2" }, { at: 5.57, label: "commit 3" }]
export const max = 11.6
const step = (label: string, start: number, end: number, track: number, cancelled = false) =>
  ({ label, start, end, track, cancelled, phase: label.startsWith("install") ? "install" as const : "checks" as const })
export const lanes: { ours: Lane[]; usual: Lane[] } = {
  ours: [
    { name: "install", steps: [step("install", .64, .72, 0)] },
    { name: "lint", steps: [step("lint", 1.03, 1.46, 0)] },
    { name: "test", steps: [step("test", 1.12, 3.42, 0, true), step("test, commit 2", 3.44, 6.2, 0, true), step("test, commit 3", 6.22, 9.85, 0)] },
    { name: "build", steps: [step("build", 10.05, 10.51, 0)] },
  ],
  usual: [
    { name: "install", steps: starts.map((from, i) => step(`install, commit ${i + 1}`, from + .64, from + .72, 0)) },
    { name: "lint", steps: starts.map((from, i) => step(`lint, commit ${i + 1}`, from + 1.03, from + 1.46, 0)) },
    { name: "test", steps: starts.map((from, i) => step(`test, commit ${i + 1}`, from + 1.12, starts[i + 1] ?? 10.32, 0, i < 2)) },
    { name: "build", steps: [step("build", 10.51, 10.97, 0)] },
  ],
}
