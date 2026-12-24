import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { test } from "node:test"
import { pathToFileURL } from "node:url"

const sha = "a".repeat(40)

/** Runs a real job (run.run.ts, one step) against a small GitHub that closes the connection where `closes` says so:
 * "before" it did what was asked, or "after". */
const job = async (closes: (request: number, method: string) => "before" | "after" | undefined, step = "", slug = true) => {
  const checks: Array<Record<string, any>> = [], methods: string[] = []
  const server = createServer(async (request, response) => {
    let body = ""
    for await (const chunk of request) body += chunk
    const method = request.method!, close = closes(methods.push(method), method)
    if (close === "before") return void request.socket.destroy()
    const send = (value: unknown) => {
      if (close === "after") return void request.socket.destroy()
      response.setHeader("content-type", "application/json").end(JSON.stringify(value))
    }
    if (method === "GET") {
      const name = new URL(request.url!, "http://x").searchParams.get("check_name"), found = checks.filter(check => check.name === name)
      return send({ total_count: found.length, check_runs: found })
    }
    const change = JSON.parse(body)
    const check = method === "PATCH" ? checks[Number(request.url!.split("/").at(-1)) - 1]! : { id: checks.length + 1, app: { slug: "fixture-app" } }
    if (method === "POST") checks.push(check)
    Object.assign(check, change, { html_url: `https://github.com/owner/repo/runs/${check.id}` })
    send(check)
  }).listen(0, "127.0.0.1")
  await once(server, "listening")
  const root = mkdtempSync(join(tmpdir(), "effect-ci-job-reporting-"))
  try {
    const workflow = join(root, "workflow.ts"), bootstrap = join(root, "fetch.mjs")
    writeFileSync(workflow, `import * as CI from ${JSON.stringify(pathToFileURL(resolve("packages/ci/src/index.ts")).href)};
      export const task = CI.step("test", () => { console.log("STEP RAN"); ${step} });
      export default CI.workflow("job", () => task);`)
    // Only this process talks to GitHub. Its waits between tries are short here.
    writeFileSync(bootstrap, `const { fetch, setTimeout: wait } = globalThis;
      globalThis.fetch = (url, init) => fetch(String(url).replace("https://api.github.com", "http://127.0.0.1:${(server.address() as AddressInfo).port}"), init);
      globalThis.setTimeout = (run, ms, ...rest) => wait(run, [250, 750, 1500].includes(ms) ? 5 : ms, ...rest);`)
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(GITHUB_|EFFECT_CI_|DRY_RUN$)/.test(key)))
    const child = spawn(process.execPath, ["--import", bootstrap, "packages/github/run.run.ts"], { stdio: ["ignore", "pipe", "pipe"], env: { ...env,
      GITHUB_ACTIONS: "true", GITHUB_TOKEN: "fixture", GITHUB_REPOSITORY: "owner/repo", EFFECT_CI_SHA: sha, EFFECT_CI_WORKFLOW: workflow,
      EFFECT_CI_ACTIONS: '["task"]', EFFECT_CI_EXTERNAL_ID: "fixture:1", ...(slug ? { EFFECT_CI_APP_SLUG: "fixture-app" } : {}) } })
    let output = ""
    for (const stream of [child.stdout, child.stderr]) stream.on("data", chunk => { output += chunk })
    const [code] = await once(child, "close") as [number | null]
    return { code, output, methods, ran: output.split("STEP RAN").length - 1, checks: checks.map(({ status, conclusion }) => ({ status, conclusion })) }
  } finally {
    server.closeAllConnections()
    server.close()
    rmSync(root, { recursive: true, force: true })
  }
}
const passed = [{ status: "completed", conclusion: "success" }]

test("a connection GitHub closes mid-request doesn't fail a green run, and makes no second check", async () => {
  for (const when of ["before", "after"] as const) {
    // The first creation, the lookup after it, and the first update.
    const closed = new Set<string>()
    const run = await job((_, method) => closed.has(method) ? undefined : (closed.add(method), when))
    assert.equal(run.code, 0, run.output)
    assert.equal(run.ran, 1)
    assert.deepEqual(run.checks, passed)
    assert.doesNotMatch(run.output, /didn't get/)
  }
})

test("progress that never arrives only warns; the result still does", async () => {
  // Every try of the first report, and the first ones of the next.
  const run = await job(request => request <= 6 ? "before" : undefined)
  assert.equal(run.code, 0, run.output)
  assert.equal(run.ran, 1)
  assert.match(run.output, /GitHub didn't get the progress of "test": fetch failed \(.*\)\. The run goes on/)
  assert.deepEqual(run.checks, passed)
})

test("a result that can't be delivered fails the job and says so", async () => {
  const run = await job(() => "before")
  assert.equal(run.code, 1, run.output)
  assert.equal(run.ran, 1)
  assert.match(run.output, /The result didn't reach GitHub, so its checks may be out of date: fetch failed/)
  assert.doesNotMatch(run.output, /Effect CI completed/)
})

test("a failing step stays a failure when connections close", async () => {
  const run = await job(request => request <= 6 ? "after" : undefined, "throw Error('no')")
  assert.equal(run.code, 1, run.output)
  assert.deepEqual(run.checks, [{ status: "completed", conclusion: "failure" }])
})

test("without an identity to look for, a creation that may have worked is never made twice", async () => {
  const run = await job((_, method) => method === "POST" ? "after" : undefined, "", false)
  assert.equal(run.code, 1, run.output)
  assert.equal(run.ran, 1)
  assert.equal(run.checks.length, 1)
  assert.match(run.output, /GitHub may have made the check/)
})
