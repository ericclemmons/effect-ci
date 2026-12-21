import assert from "node:assert/strict"
import test from "node:test"
import * as Trace from "./trace.ts"

const root = "/repo"
const run = (writes: ReadonlyArray<string>): Trace.RawTrace =>
  ({ exitCode: 0, incomplete: null, reads: [`${root}/src/a.txt`], readDirs: [], writes: writes.map(path => `${root}/${path}`) })

test("making a tool's cache folder isn't an install, even when the tracer reports node_modules as made (Linux fspy)", () => {
  // `mkdir -p dist node_modules/.vite`: on Linux, fspy reports the mkdir of the existing node_modules too.
  assert.equal(Trace.uncacheable(root, run(["dist", "node_modules", "node_modules/.vite", "node_modules/.vite/stamp"])), undefined)
  assert.equal(Trace.uncacheable(root, run(["packages/a/node_modules", "packages/a/node_modules/.cache/x"])), undefined)
  // `vitest run` (Vitest 5) keeps its module cache in node_modules/.vitest-cache.
  assert.equal(Trace.uncacheable(root, run(["node_modules/.vitest-cache", "node_modules/.vitest-cache/_manifest.json"])), undefined)
  const inputs = Trace.tracedInputs(root, root, run(["dist", "node_modules", "node_modules/.vite/stamp"]))
  assert.deepEqual([...inputs.writes].sort(), ["dist"])
})

test("an install beside a tool's cache is still an install", () => {
  assert.equal(Trace.uncacheable(root, run(["node_modules", "node_modules/.vite/stamp", "node_modules/pkg/index.js"])), "it installs dependencies")
  assert.equal(Trace.uncacheable(root, run(["node_modules", "node_modules/pkg"])), "it installs dependencies")
  assert.equal(Trace.uncacheable(root, run(["node_modules"])), "it installs dependencies")
})

test("a big trace's inputs take milliseconds, not minutes (each path no longer scans every write)", () => {
  // A docs build writes tens of thousands of files. Scanning every write per path made this
  // quadratic: 10k writes took 5.6s, and a check's Durable Object burned 203s of CPU.
  const writes = Array.from({ length: 50_000 }, (_, i) => `${root}/dist/d${i % 200}/f${i}.js`).concat(`${root}/node_modules/.vite/x`)
  const reads = Array.from({ length: 50_000 }, (_, i) => `${root}/src/s${i % 300}/f${i}.ts`)
  // CPU time, so a busy machine can't fail it.
  const start = process.cpuUsage()
  const inputs = Trace.tracedInputs(root, root, { reads, readDirs: [`${root}/src`, `${root}/dist/d1`], writes })
  const took = process.cpuUsage(start).user / 1000
  assert.ok(took < 2000, `took ${Math.round(took)}ms`)
  assert.equal(inputs.files.length, 50_000)
  // Paths alone can't say dist/d1 is new: a listed folder stays, and matches no commit when it is.
  assert.deepEqual(inputs.dirs, ["src", "dist/d1"])
  assert.equal(Trace.uncacheable(root, { exitCode: 0, incomplete: null, reads, readDirs: [], writes }), undefined)
})
