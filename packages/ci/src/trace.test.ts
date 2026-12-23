import assert from "node:assert/strict"
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { cannotStart, insideTrace, rawTrace, tracedEnvironment } from "./trace.ts"

const fakeTracer = (directory: string, name: string, script: string) => {
  const path = join(directory, name)
  writeFileSync(path, `#!/bin/sh\n${script}\n`)
  chmodSync(path, 0o755)
  return path
}

test("effect-ci-trace's and fspy's environment markers mean a trace is active", () => {
  assert.equal(tracedEnvironment({ EFFECT_CI_TRACED: "1" }), true)
  // fspy sets FSPY=1 for everything it traces, Vite+'s cached tasks included.
  assert.equal(tracedEnvironment({ FSPY: "1" }), true)
  assert.equal(tracedEnvironment({ PATH: "/usr/bin" }), false)
  assert.equal(insideTrace(undefined, { FSPY: "1" }), true)
  assert.equal(insideTrace(undefined, {}), false)
})

test("with a cleared environment, the tracer's refusal of an outer session means a trace is active", () => {
  const directory = mkdtempSync(join(tmpdir(), "effect-ci-trace-test-"))
  try {
    // What effect-ci-trace does under Linux's seccomp filter, which outlives a cleared environment.
    const nested = fakeTracer(directory, "nested", `echo "effect-ci-trace: already tracked by an outer fspy session" >&2; exit 127`)
    assert.equal(insideTrace(nested, {}), true)
    const free = fakeTracer(directory, "free", `printf '{}' > "$1"; shift; exec "$@"`)
    assert.equal(insideTrace(free, {}), false)
    assert.equal(cannotStart(free), false)
    assert.equal(cannotStart(nested), false)
    // Any other failure isn't a nested trace: this tracer can't start here.
    const broken = fakeTracer(directory, "broken", `echo "effect-ci-trace: no such file" >&2; exit 127`)
    assert.equal(insideTrace(broken, {}), false)
    assert.equal(cannotStart(broken), true)
    // On musl its loader is missing, so the system can't start the file at all.
    const loaderless = join(directory, "loaderless")
    writeFileSync(loaderless, "#!/no/such/loader\n")
    chmodSync(loaderless, 0o755)
    assert.equal(cannotStart(loaderless), true)
    assert.equal(cannotStart(undefined), false)
    // The environment answers first, without starting the tracer.
    assert.equal(insideTrace(free, { EFFECT_CI_TRACED: "1" }), true)
  } finally {
    rmSync(directory, { force: true, recursive: true })
  }
})

test("what a tracer wrote and nobody can read back is unknown, never nothing", () => {
  const whole = { exitCode: 0, incomplete: null, reads: ["/a/it's.txt"], readDirs: [], writes: [], folders: [], links: [], moves: [] }
  assert.deepEqual(rawTrace(JSON.stringify(whole)), whole)
  for (const text of ["", "null", "{}", '{"reads":["/a"],"readDirs":[]', JSON.stringify({ ...whole, reads: undefined }), JSON.stringify({ ...whole, reads: [1] }),
    // As older tracers wrote them.
    JSON.stringify({ ...whole, reads: [`"/a/it\\'s.txt"`] }), JSON.stringify({ ...whole, writes: [`"/a/cafe\\u{301}.txt"`] }), JSON.stringify({ ...whole, links: [["/a/b", `"it\\'s"`]] }),
    JSON.stringify({ ...whole, reads: ["/a/caf\uFFFD.txt"] })])
    assert.ok(rawTrace(text).incomplete, text)
})
