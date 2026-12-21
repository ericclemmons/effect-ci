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
