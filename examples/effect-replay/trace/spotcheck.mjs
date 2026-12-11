// Runs inside the trace Container: one job through effect-ci's own trace cache, as traceExec
// does (packages/ci/src/trace.ts, copied in from origin/main): a stored record whose inputs all
// still match is a hit, and the job doesn't run; otherwise it runs under effect-ci-trace and,
// when it passes, its record is stored. The cache folder persists across commits, the way a
// host's shared store would.
//
//   node spotcheck.mjs <root> <job-name> <script-file>   → prints one SPOTCHECK {...} line
import { spawnSync } from "node:child_process"
import { readFileSync, renameSync } from "node:fs"
import { join } from "node:path"
import * as Trace from "./effect-ci/trace.ts"

const [root, job, scriptFile] = process.argv.slice(2)
const command = `bash --noprofile --norc -eo pipefail ${scriptFile}`
const key = Trace.traceKey(root, root, command, {})
const record = Trace.readRecord(root, key)
const changed = record && Trace.changedInput(root, record)
const started = Date.now()
if (record && changed === undefined) {
  Trace.restoreOutputs(root, record)
  console.log(`SPOTCHECK ${JSON.stringify({ job, decision: "hit", seconds: (Date.now() - started) / 1000 })}`)
  process.exit(0)
}
Trace.ensureCacheDirectory(root)
const base = join(Trace.cacheDirectory(root), key)
const run = spawnSync("effect-ci-trace", [`${base}.run.json`, "sh", "-c", command], { cwd: root, encoding: "utf8", maxBuffer: 1 << 28, env: { ...process.env, EFFECT_CI_TRACED: "1" } })
const trace = JSON.parse(readFileSync(`${base}.run.json`, "utf8"))
const next = Trace.recordRun(root, root, command, trace)
if (next) {
  renameSync(`${base}.run.json.stdout`, `${base}.stdout`); renameSync(`${base}.run.json.stderr`, `${base}.stderr`)
  Trace.writeRecord(root, key, next)
}
console.log(`SPOTCHECK ${JSON.stringify({ job, decision: "miss", changed: record ? changed : "no previous run", exitCode: trace.exitCode,
  stored: !!next, inputs: next ? Object.keys(next.files).length : 0, seconds: (Date.now() - started) / 1000 })}`)
if (trace.exitCode) console.log(run.stdout.slice(-2000) + run.stderr.slice(-2000))
