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
export const lanes: Lane[] = [
  { name: "Effect CI", tone: "effect", total: { at: 10.51, text: "lint ×1" }, steps: [
    { label: "▸ install", start: .64, end: .72, track: 0 }, { label: "▸ lint", start: 1.03, end: 1.46, track: 0 },
    { label: "▸ test", start: 1.12, end: 3.42, state: "cancelled", track: 1 }, { label: "▸ test, commit 2", start: 3.44, end: 6.2, state: "cancelled", track: 1 }, { label: "▸ test, commit 3", start: 6.22, end: 9.85, track: 1 },
    { label: "▸ build", start: 10.05, end: 10.51, track: 0 },
  ] },
  { name: "Start over", tone: "github", total: { at: 10.97, text: "lint ×3" }, steps: [
    ...starts.flatMap((from, i) => [{ label: "▸ install", start: from + .64, end: from + .72, track: 0 }, { label: "▸ lint", start: from + 1.03, end: from + 1.46, track: 0 },
      { label: `▸ test, commit ${i + 1}`, start: from + 1.12, end: starts[i + 1] ?? 10.32, state: i < 2 ? "cancelled" as const : undefined, track: 1 }]),
    { label: "▸ build", start: 10.51, end: 10.97, track: 0 },
  ] },
]
