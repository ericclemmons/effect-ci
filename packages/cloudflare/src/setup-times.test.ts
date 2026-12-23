import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import test from "node:test"
import * as CI from "@effect-ci/ci"
import { machineFacts, machineScript } from "./machine-facts.ts"
import { projectInstall } from "../../../apps/effect-ci/src/standalone-program.ts"
import { execLine, insideSpans, setupSpans, shownLine, shownScript, timedSetup } from "./setup-times.ts"

// GNU `date`, for a Mac: each call is a second after the last.
const date = `echo 1700000000 > "$CLOCK"; date() { now=$(( $(cat "$CLOCK") + 1 )); echo "$now" > "$CLOCK"; echo "\${1#+}" | sed "s/%s%3N/\${now}000/"; }`
const run = (script: string, clock: string) => execFileSync("bash", ["-euc", `${date}\n${script}`], { encoding: "utf8", env: { ...process.env, CLOCK: clock } })

test("each setup item gets its own time, whatever the items print", () => {
  const clock = `${process.env.TMPDIR ?? "/tmp"}/effect-ci-setup-clock-${process.pid}`
  const stdout = run(timedSetup([["git", "echo token=SECRET"], ["ci command", "echo 'effect-ci-setup nonsense'"], ["pnpm", "true"]]), clock)
  assert.deepEqual(setupSpans(stdout, 10_000), [
    { where: "exec", name: "git", start: 7_000, end: 8_000 },
    { where: "exec", name: "ci command", start: 8_000, end: 9_000 },
    { where: "exec", name: "pnpm", start: 9_000, end: 10_000 },
  ])
  // An image whose `date` has no milliseconds, or a setup that failed halfway: no times, and no guess.
  assert.deepEqual(setupSpans("effect-ci-setup 17 git\n", 10_000), [])
})

test("a machine says what it is, and only that", () => {
  const said = (location: string, model: string) => machineFacts(`effect-ci-machine 23 4 ${location} ${model}\n`, "standard-4", "the prepared copy")
  assert.deepEqual(said("ord07", "AMD EPYC 9655 96-Core Processor"), { cpus: 4, cpuMs: 23, model: "AMD EPYC 9655 96-Core Processor", location: "ord07", size: "standard-4", from: "the prepared copy" })
  assert.deepEqual(said("?", ""), { cpus: 4, cpuMs: 23, size: "standard-4", from: "the prepared copy" })
  assert.deepEqual(said("10.0.0.1", "https://user:SECRET@host/"), { cpus: 4, cpuMs: 23, size: "standard-4", from: "the prepared copy" }, "an image can't put anything else there")
  assert.equal(machineFacts("", "standard-4", "the prepared copy"), undefined)
  const clock = `${process.env.TMPDIR ?? "/tmp"}/effect-ci-machine-clock-${process.pid}`
  assert.equal(machineFacts(run(`nproc() { echo 4; }\nCLOUDFLARE_LOCATION=ord07\n${machineScript} 2>/dev/null`, clock), "standard-4", "the prepared copy")?.location, "ord07")
})

test("a command is shown by its real line only when the host wrote it", () => {
  assert.equal(execLine("# effect-ci run build\nr=...; $r run build"), "ci run build")
  assert.equal(execLine("# effect-ci plan\nrm -f x"), "ci plan")
  assert.equal(execLine(projectInstall("pnpm install --frozen-lockfile")), "pnpm install --frozen-lockfile")
  assert.equal(execLine(projectInstall("npm ci && (cd './app' && npm install)", "app")), "npm ci")
  for (const theirs of ["curl -H 'authorization: SECRET' https://example.invalid", "TOKEN=SECRET pnpm install --frozen-lockfile", "echo SECRET\n# effect-ci run SECRET\n", "cat > /tmp/SECRET <<'E'"])
    assert.equal(execLine(theirs), undefined, theirs)
})

test("a project's own command is the line the run's output shows, without a secret", () => {
  const redact = (text: string) => CI.scrubSecrets(text, ["SECRET-VALUE"])
  assert.equal(shownLine("pnpm run build", redact), "$ pnpm run build")
  assert.equal(shownLine("curl -H 'authorization: SECRET-VALUE' https://example.invalid\necho two", redact), "$ curl -H 'authorization: [redacted]' https://example.invalid …")
  assert.ok(!shownLine(`${"x".repeat(195)}SECRET-VALUE`, redact).includes("SECRET"), "cut only after it is redacted")
})

test("a command's script comes with its times on the host's clock, and without secrets", () => {
  const line = JSON.stringify(["$ pnpm build", 1_700_000_000_100, 1_700_000_000_900, "build", { text: "a hunter2 && cd x", file: "package.json", parts: [{ name: "a hunter2", start: 1_700_000_000_200, end: 1_700_000_000_300 }, { name: "cd x" }] }])
  const [span] = insideSpans(["1700000001000", line], 1_700_000_002_000), hide = (text: string) => text.replaceAll("hunter2", "[REDACTED]")
  assert.deepEqual(shownScript(span!.script!, hide), { text: "a [REDACTED] && cd x", file: "package.json", parts: [{ name: "a [REDACTED]", start: 1_700_000_001_200, end: 1_700_000_001_300 }, { name: "cd x" }] })
})
