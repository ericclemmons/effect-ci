import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"
import { fileURLToPath } from "node:url"
import test from "node:test"
import { artifactsRunId, landedRunId, queueRunId } from "@effect-ci/app/run-ids"

test("ci profile looks back: the last push with all its runs, by ci push or git push, a commit, or a run", { timeout: 60_000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), "effect-ci-profile-"))
  /** The host's runs: when each started, in seconds. It takes 5. */
  const runs = new Map<string, number>()
  const server = createServer((request, response) => {
    const start = runs.get(/^\/runs\/([^/]+)\/events$/.exec(request.url!)?.[1] ?? "")
    response.writeHead(start === undefined ? 404 : 200).end(start === undefined ? "" : [["workflow_queued", 0], ["workflow_running", 1], ["workflow_completed", 5]]
      .map(([type, at]) => JSON.stringify({ type, timestamp: (start + Number(at)) * 1000 })).join("\n"))
  })
  t.after(() => { server.closeAllConnections(); server.close(); rmSync(root, { recursive: true, force: true }) })
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
  const address = server.address(); assert.ok(address && typeof address !== "string")
  const origin = `http://127.0.0.1:${address.port}`
  const real = execFileSync("which", ["git"], { encoding: "utf8" }).trim()
  const git = (...args: string[]) => execFileSync(real, ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd: root, encoding: "utf8" }).trim()
  const commit = (message: string) => { git("commit", "-qm", message, "--allow-empty"); return git("rev-parse", "HEAD") }
  git("init", "-q", "-b", "main"); git("remote", "add", "origin", `${origin}/git/demo.git`)
  mkdirSync(join(root, "bin")); mkdirSync(join(root, "home"))
  // Git, except that `git push` says what the host streams back.
  writeFileSync(join(root, "bin/git"), `#!/bin/sh\ncase " $* " in *" push "*) printf '%s\\n' "$SAID" >&2; exit 0;; esac\nexec ${real} "$@"\n`)
  chmodSync(join(root, "bin/git"), 0o755)
  let exit: number | null = null
  const ci = (args: string[], said: ReadonlyArray<string> = []) => new Promise<string>((resolve, reject) => {
    const child = spawn(process.execPath, [fileURLToPath(new URL("./effect-ci.ts", import.meta.url)), ...args, "--format=text"], { cwd: root,
      env: { ...process.env, HOME: join(root, "home"), PATH: `${join(root, "bin")}${delimiter}${process.env.PATH}`, SAID: said.map(line => `remote: effect-ci: ${line}`).join("\n"),
        EFFECT_CI_REMOTE_URL: origin, EFFECT_CI_REMOTE_TOKEN: "", EFFECT_CI_REMOTE_PROFILE: join(root, "none.json"), CF_ACCESS_TOKEN: "fixture" } })
    let output = ""
    child.stdout.on("data", chunk => { output += chunk }); child.stderr.on("data", chunk => { output += chunk })
    child.on("error", reject); child.on("close", code => { exit = code; resolve(output) })
  })
  const shown = (output: string) => [...output.matchAll(/^run (\S+)$/gm)].map(match => match[1])

  const first = commit("first"), queue = queueRunId("demo", "main", first), landed = landedRunId("demo", "main", first)
  runs.set(queue, 100).set(landed, 106)
  await ci(["push"], [`main ${first.slice(0, 7)}: run ${origin}/runs/${queue}`, `${first.slice(0, 7)} on main: run ${origin}/runs/${landed}`, "CI 11.4 s · ci profile"])
  const last = await ci(["profile"])
  assert.deepEqual(shown(last), [queue, landed], last)
  assert.match(last, new RegExp(`^commit ${first.slice(0, 7)}: CI 11\\.4 s after the code was stored$`, "m"))
  assert.match(last, /^CI total: 11\.00 s, not covered: 9\.00 s$/m)

  // Answered by an earlier run: that run's time isn't this push's.
  commit("empty")
  await ci(["push"], [`✓ main 1234567: checks passed, nothing they read changed: ${origin}/runs/${queue}`, "CI 0.8 s · ci profile"])
  const answered = await ci(["profile"])
  assert.deepEqual(shown(answered), [], answered)
  assert.match(answered, /CI 0\.8 s after the code was stored\nNo run: earlier results answered it\./)

  // Its checks were left to a newer commit: not a pass, and nothing failed.
  const superseded = await ci(["push"], ["↷ check-a: cancelled, superseded by afdd4f6: 'a/input.txt' changed", "↷ quick 9aee5cb: superseded by afdd4f6", "CI 43.9 s · ci profile"])
  assert.match(superseded, /Error \[CI_SUPERSEDED\]: ↷ quick 9aee5cb: superseded by afdd4f6/)
  assert.equal(exit, 1)
  await ci(["push"], [`✓ main 1234567: already passed on retitle: ${origin}/runs/${queue}`, "CI 0.8 s · ci profile"])
  assert.deepEqual(shown(await ci(["profile"])), [])

  // A plain `git push` after it, as Git writes it down.
  const third = commit("third"), branch = artifactsRunId("demo", third)
  runs.set(branch, 200)
  execFileSync(real, ["update-ref", "--create-reflog", "-m", "update by push", "refs/remotes/origin/feature", third], { cwd: root,
    env: { ...process.env, GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid", GIT_COMMITTER_DATE: `${Math.ceil(Date.now() / 1000) + 5} +0000` } })
  assert.deepEqual(shown(await ci(["profile"])), [branch])

  assert.deepEqual(shown(await ci(["profile", first.slice(0, 7)])), [queue, landed])
  assert.deepEqual(shown(await ci(["profile", `${origin}/runs/${landed}`])), [landed])
  assert.match(await ci(["profile", "HEAD~1"]), /The host has no run of [0-9a-f]{7}/)
})
