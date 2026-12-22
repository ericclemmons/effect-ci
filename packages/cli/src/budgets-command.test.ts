import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"
import { fileURLToPath } from "node:url"
import test from "node:test"

type Recorded = { run: string; endMs: number; steps: ReadonlyArray<readonly [string, number, number]> }
const { runs } = JSON.parse(readFileSync(new URL("./budget-runs.json", import.meta.url), "utf8")) as { runs: Record<string, Recorded> }
const ndjson = ({ endMs, steps }: Recorded) => [{ type: "workflow_queued", timestamp: 0 },
  ...steps.flatMap(([stepName, start, end]) => [{ type: "step_started", timestamp: start, stepName }, { type: "step_completed", timestamp: end, stepName }]),
  { type: "workflow_completed", timestamp: endMs }].map(event => JSON.stringify(event)).join("\n")

test("ci profile --budgets fails on the recorded slow push and passes the fast one; ci push says it and still succeeds", { timeout: 60_000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), "effect-ci-budgets-"))
  const server = createServer((request, response) => {
    const run = Object.values(runs).find(({ run }) => request.url === `/runs/${run}/events`)
    response.writeHead(run ? 200 : 404).end(run ? ndjson(run) : "")
  })
  t.after(() => { server.closeAllConnections(); server.close(); rmSync(root, { recursive: true, force: true }) })
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
  const address = server.address(); assert.ok(address && typeof address !== "string")
  const origin = `http://127.0.0.1:${address.port}`
  const git = execFileSync("which", ["git"], { encoding: "utf8" }).trim()
  for (const args of [["init", "-q", "-b", "main"], ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", "init", "--allow-empty"],
    ["remote", "add", "origin", `${origin}/git/demo.git`]]) execFileSync(git, args, { cwd: root })
  mkdirSync(join(root, ".agents")); mkdirSync(join(root, "bin")); mkdirSync(join(root, "home"))
  copyFileSync(new URL("../../../.agents/budgets.json", import.meta.url), join(root, ".agents/budgets.json"))
  // Git, except that `git push` says what the host streams back.
  writeFileSync(join(root, "bin/git"), `#!/bin/sh\ncase " $* " in *" push "*) echo "remote: effect-ci: main 6971038: run ${origin}/runs/$PUSHED" >&2; exit 0;; esac\nexec ${git} "$@"\n`)
  chmodSync(join(root, "bin/git"), 0o755)
  const ci = (args: string[], pushed = "") => new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(process.execPath, [fileURLToPath(new URL("./effect-ci.ts", import.meta.url)), ...args], { cwd: root,
      env: { ...process.env, HOME: join(root, "home"), PATH: `${join(root, "bin")}${delimiter}${process.env.PATH}`, PUSHED: pushed, GITHUB_ACTIONS: "false",
        EFFECT_CI_REMOTE_URL: origin, EFFECT_CI_REMOTE_TOKEN: "", EFFECT_CI_REMOTE_PROFILE: join(root, "none.json"), CF_ACCESS_TOKEN: "fixture" } })
    let stdout = "", stderr = ""
    child.stdout.on("data", chunk => { stdout += chunk }); child.stderr.on("data", chunk => { stderr += chunk })
    child.on("error", reject); child.on("close", code => resolve({ code, stdout, stderr }))
  })
  const [slow, fast] = [runs["slow"]!.run, runs["fast"]!.run]

  const failed = await ci(["profile", slow, "--budgets", "--format=text"])
  assert.equal(failed.code, 1, failed.stdout + failed.stderr)
  assert.match(failed.stdout, /✗ plan took 5\.3s, budget 0\.5s, held at 1\.0s \(PERF-PLAN\)/)
  assert.match(failed.stdout, /✗ plan used a Container and should need none/)

  const passed = await ci(["profile", fast, runs["noPlanContainer"]!.run, runs["noPlanContainer2"]!.run, "--budgets", "--format=json"])
  assert.equal(passed.code, 0, passed.stdout + passed.stderr)
  assert.equal(JSON.parse(passed.stdout).budgets.ok, true)

  const pushed = await ci(["push", "--format=text"], slow)
  assert.equal(pushed.code, 0, pushed.stdout + pushed.stderr)
  assert.match(pushed.stderr, /effect-ci: ✗ budget: plan took 5\.3s, budget 0\.5s/)
  const quiet = await ci(["push", "--format=text"], fast)
  assert.equal(quiet.code, 0, quiet.stderr)
  assert.doesNotMatch(quiet.stderr, /budget/)
})
