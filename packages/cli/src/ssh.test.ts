// `ci ssh` against a host and a `cf` that are both made up: what it asks, waits for, connects to and ends with.
import assert from "node:assert/strict"
import test from "node:test"
import * as Effect from "effect/Effect"
import * as Result from "effect/Result"
import { ssh, type Ran, type SshDependencies } from "./ssh.ts"

const step = (name: string, output: unknown) => ({ type: "step_completed", timestamp: 1, stepName: `${name}-1`, output })
const failed = step(`check:"build"`, { check: "build", result: "failed", failure: { exitCode: 2, lines: ["src/index.ts:4:7 error TS2322"], target: "build" } })
const open = step("ssh:open", { is: "open", container: "machine", account: "ours", shell: "/tmp/ci-shell", unset: ["NPM_TOKEN"] })
const closed = step("ssh:closed", { is: "closed" }), over = { type: "workflow_errored", timestamp: 2, error: { message: "build failed" } }

interface World { readonly runs?: ReadonlyArray<ReadonlyArray<object>>; readonly answers?: ReadonlyArray<readonly [number, object]>; readonly cf?: (args: ReadonlyArray<string>) => Ran | undefined; readonly terminal?: boolean; /** The stream stays open after its events, as a live run's does. */ readonly live?: true }
const inside: Ran = { exitCode: 7, stdout: "out", stderr: "err" }
const look = async ({ runs = [[failed, open]], answers, cf = args => args[0] === "auth" ? { exitCode: 0, stdout: JSON.stringify({ accounts: [{ id: "ours" }] }), stderr: "" } : inside, terminal = false, live }: World = {}, command: ReadonlyArray<string> = ["npm", "test"], more: { yes?: boolean; capture?: boolean } = {}) => {
  const asked: Record<string, unknown>[] = [], connected: ReadonlyArray<string>[] = [], notes: string[] = []
  const deps: SshDependencies = { origin: "https://ci.example", headers: async () => ({ "cf-access-token": "t" }), repo: "app", branch: "feature", commits: ["a".repeat(40)], terminal,
    note: line => { notes.push(line) }, cf: args => Effect.sync(() => { if (args[0] === "containers") connected.push(args); return cf(args) }),
    fetch: (async (url: string, init: RequestInit) => {
      if (init.method === "POST") {
        asked.push(JSON.parse(init.body as string) as Record<string, unknown>)
        const [status, body] = answers?.[asked.length - 1] ?? [200, { run: `run-${asked.length - 1}`, commit: "a".repeat(40) }]
        return Response.json(body, { status })
      }
      const events = runs[Number(/run-(\d+)/.exec(url)![1])]!
      return new Response(new ReadableStream({ start: controller => { controller.enqueue(new TextEncoder().encode(events.map(event => `${JSON.stringify(event)}\n`).join(""))); if (!live) controller.close() } }))
    }) as unknown as typeof fetch }
  const result = await Effect.runPromise(ssh(deps, { check: "build", command, yes: false, capture: false, ...more }).pipe(Effect.result))
  return { asked, connected, notes, done: Result.isSuccess(result) ? result.success : undefined, error: Result.isFailure(result) ? result.failure : undefined }
}

test("a check that fails again: the command runs in its machine, as typed, and its exit code is the result", async () => {
  for (const live of [true, undefined]) {
    const { asked, connected, notes, done } = await look({ ...(live ? { live } : {}) }, ["node", "-p", "1 + 1"])
    assert.deepEqual(asked, [{ repo: "app", branch: "feature", commits: ["a".repeat(40)], check: "build", accounts: ["ours"] }])
    assert.deepEqual(connected, [["containers", "ssh", "machine", "--", "/tmp/ci-shell", "node", "-p", "1 + 1"]])
    assert.deepEqual([done?.exitCode, done?.passed, done?.stdout], [7, false, undefined])
    assert.ok(notes.includes("  src/index.ts:4:7 error TS2322") && notes.includes("NPM_TOKEN isn't set here"), notes.join("\n"))
  }
  assert.deepEqual((await look({}, ["ls"], { capture: true })).done?.stdout, "out", "for --format=json")
})

test("a shell needs a terminal; without one it says what to type, and starts nothing", async () => {
  const { error, asked } = await look({}, [])
  assert.match(error!.message, /ci ssh build -- <command>/)
  assert.deepEqual([error!.usage, asked], [true, []])
  assert.deepEqual((await look({ terminal: true }, [])).connected, [["containers", "ssh", "machine", "--", "/tmp/ci-shell"]])
})

test("one that passes this time: nothing to open", async () => {
  const { done, connected } = await look({ runs: [[{ type: "workflow_completed", timestamp: 1 }]], live: true })
  assert.deepEqual([done?.passed, done?.exitCode, connected], [true, 0, []])
})

test("no cf, or no sign-in: it says what to type before anything runs", async () => {
  for (const [ran, message] of [[undefined, /npm i -g cf/], [{ exitCode: 0, stdout: "1.0.0-rc.7\n", stderr: "" }, /^cf 1\.0\.0-rc\.7 is too old: ci ssh needs 1\.0\.0 or later\n {2}npm i -g cf$/], [{ exitCode: 1, stdout: `{"authenticated":false}`, stderr: "" }, /cf auth login/], [{ exitCode: 1, stdout: "not signed in", stderr: "" }, /cf auth login/]] as const) {
    const { error, asked } = await look({ cf: () => ran })
    assert.match(error!.message, message)
    assert.deepEqual(asked, [])
  }
})

test("what the host refuses is said in its words", async () => {
  const { error, connected } = await look({ runs: [[step("image-0123456789ab:ssh:refused", { is: "refused", message: "deploy ships: ci ssh doesn't open it" }), over]] })
  assert.deepEqual([error!.message, error!.refused, connected], ["deploy ships: ci ssh doesn't open it", true, []])
  assert.equal((await look({ answers: [[403, { message: "another account" }]] })).error!.message, "another account")
  assert.match((await look({ answers: [[404, {}]] })).error!.message, /older than ci ssh/)
})

test("the machine it joins just closed: it gets another one, once", async () => {
  const joined = { run: "run-0", commit: "a".repeat(40), joined: true }
  const { asked, connected, done } = await look({ runs: [[failed, open, closed, over], [failed, open]], answers: [[200, joined], [200, { ...joined, run: "run-1", joined: undefined }]] })
  assert.deepEqual([asked.length, connected.length, done?.run], [2, 1, "run-1"])
  const { error } = await look({ runs: [[failed, open, closed, over]] })
  assert.match(error!.message, /closed before you got in/)
})

test("a check whose Container was lost has nothing to open", async () => {
  assert.match((await look({ runs: [[over]] })).error!.message, /^build couldn't be opened: build failed$/)
})
