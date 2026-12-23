// What a host makes of the Docker daemon's own word on whether a container ran during a check. Real Docker: git-answers.test.ts.
import assert from "node:assert/strict"
import * as fs from "node:fs"
import * as http from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { changedInput, changesOf } from "@effect-ci/ci/supersede"
import { checkReadsOf } from "./check-reads.ts"
import { dockerRan } from "./docker-ran.ts"

interface Daemon { readonly events?: ReadonlyArray<readonly [type: string, secondsAfter: number]>; readonly running?: number; readonly answers?: false; readonly startedAgain?: true; readonly gone?: true; readonly none?: true; readonly env?: NodeJS.ProcessEnv }
const ran = async (t: test.TestContext, { events = [], running = 0, answers, startedAgain, gone, none, env = {} }: Daemon) => {
  const folder = fs.mkdtempSync(join(tmpdir(), "docker-ran-")), at = { program: join(folder, "dockerd"), socket: join(folder, "sock"), pid: join(folder, "pid") }, started = join(folder, "started")
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }))
  const server = http.createServer((request, response) => {
    if (answers === false) return void response.writeHead(500).end("{}")
    const since = fs.statSync(started).mtimeMs
    response.end(request.url === "/containers/json" ? JSON.stringify(Array(running).fill({ Id: "a" })) : events.map(([Type, after]) => `${JSON.stringify({ Type, timeNano: (since + after * 1000) * 1e6 })}\n`).join(""))
  })
  t.after(() => { server.close() })
  if (!none) fs.writeFileSync(at.program, "")
  const start = async () => { if (!none && !gone) await new Promise<void>(resolve => { server.listen(at.socket, resolve) }); fs.writeFileSync(at.pid, "1") }
  if (!startedAgain) await start()
  await new Promise(resolve => { setTimeout(resolve, 20) })
  fs.writeFileSync(started, "")
  await new Promise(resolve => { setTimeout(resolve, 20) })
  if (startedAgain) await start()
  return dockerRan(fs, http, env, started, at)
}
const cases: Record<string, readonly [Daemon, boolean]> = {
  "there is no Docker": [{ none: true }, false],
  "nothing happened": [{}, false],
  "a container ran before the check": [{ events: [["container", -9], ["container", -8]] }, false],
  "it built an image": [{ events: [["builder", 0.001], ["image", 0.001]] }, false],
  "a container ran": [{ events: [["image", 0.001], ["container", 0.001]] }, true],
  "something else happened that isn't known": [{ events: [["plugin", 0.001]] }, true],
  "a container from before still runs": [{ events: [["container", -9]], running: 1 }, true],
  "the daemon's list may be cut short": [{ events: Array(256).fill(["image", 0.001]) }, true],
  "the daemon's list is full, from before the check on": [{ events: [["container", -9], ...Array(255).fill(["image", 0.001])] }, false],
  "the daemon fails": [{ answers: false }, true],
  "the daemon is gone": [{ gone: true }, true],
  "the daemon was started again": [{ startedAgain: true }, true],
  "another daemon is used": [{ none: true, env: { DOCKER_HOST: "tcp://127.0.0.1:2375" } }, true],
  "the daemon is named": [{ env: { DOCKER_HOST: "unix:///var/run/docker.sock" } }, false],
}
for (const [name, [daemon, expected]] of Object.entries(cases)) test(`a container ran, as far as a host knows, when ${name}: ${expected}`, async t => { assert.equal(await ran(t, daemon), expected) })

test("with a container, any changed file counts and the commit alone doesn't", () => {
  const trace = { exitCode: 0, incomplete: null, reads: ["/r/a.txt"], readDirs: [], writes: [], followed: true }
  const why = (paths: ReadonlyArray<string>, docker: boolean, ships = false) => changedInput(checkReadsOf("/r", "/r", { ...trace, ...(docker ? { docker } : {}) }), { ...changesOf("a", "b", paths.map(path => ["M", path] as const)), ...(ships ? {} : { answers: { "its commit": "" } }) })
  assert.equal(why(["b.txt"], true), "b.txt (Docker may have read it)")
  assert.equal(why(["a.txt", "b.txt"], true), "a.txt")
  assert.equal(why([], true), undefined)
  assert.equal(why([], true, true), ".git, asked for its commit", "a check that may ship under the commit's name")
  assert.equal(why([], false, true), undefined)
  assert.equal(why(["b.txt"], false), undefined)
  assert.equal(checkReadsOf("/r", "/r", { ...trace, docker: true }, { untracked: ["built.txt"] }), undefined, "a file nothing explains")
})
