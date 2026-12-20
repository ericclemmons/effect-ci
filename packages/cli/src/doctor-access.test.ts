import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import { mkdtemp, writeFile, rm } from "node:fs/promises"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import test from "node:test"

test("doctor checks Access-only host access (session or service token) and never starts a run", async () => {
  const directory = await mkdtemp(join(tmpdir(), "effect-ci-access-only-")), server = createServer()
  let enrolled = true, allowed = true, capabilityReads = 0
  const paths: string[] = []
  const bin = fileURLToPath(new URL("./effect-ci.ts", import.meta.url))
  try {
    await writeFile(join(directory, "package.json"), JSON.stringify({ name: "access-fixture", scripts: { test: "node test.mjs", build: "node build.mjs" } }))
    for (const args of [["init", "-q"], ["config", "user.name", "CI fixture"], ["config", "user.email", "ci@example.invalid"],
      ["add", "package.json"], ["commit", "-qm", "Access fixture"], ["remote", "add", "origin", "https://github.com/example/project.git"]])
      execFileSync("git", args, { cwd: directory })
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
    const address = server.address(); assert.ok(address && typeof address !== "string")
    const origin = `http://127.0.0.1:${address.port}/demo`
    server.on("request", (request, response) => {
      paths.push(request.url!)
      assert.equal(request.headers.authorization, undefined)
      // An Access session wins; an Access service token (agents) is the fallback.
      if (request.headers["cf-access-token"]) {
        assert.equal(request.headers["cf-access-token"], "fixture-owner-access")
        assert.equal(request.headers["cf-access-client-secret"], undefined)
      } else {
        assert.equal(request.headers["cf-access-client-id"], "fixture-service-id")
        assert.equal(request.headers["cf-access-client-secret"], "fixture-service-secret")
      }
      assert.equal(request.url, "/demo/capabilities")
      capabilityReads++
      response.writeHead(allowed ? 200 : 401, { "content-type": "application/json" })
      response.end(JSON.stringify({ protocol: "effect-ci-remote-v1", targets: [],
        ...(enrolled ? { authentication: ["api-token", "cloudflare-access-identity"] } : {}) }))
    })
    const run = (args: string[], serviceOnly = false, githubActions = false) => new Promise<{ code: number | null; output: string }>((resolve, reject) => {
      const child = spawn(process.execPath, [bin, ...args, "--format=json"], { cwd: directory,
        env: { ...process.env, GITHUB_ACTIONS: String(githubActions), EFFECT_CI_OIDC_TOKEN: "",
          ACTIONS_ID_TOKEN_REQUEST_URL: "", ACTIONS_ID_TOKEN_REQUEST_TOKEN: "",
          EFFECT_CI_REMOTE_URL: origin, EFFECT_CI_REMOTE_TOKEN: "",
          EFFECT_CI_REMOTE_PROFILE: join(directory, "missing-profile.json"), CF_ACCESS_TOKEN: serviceOnly ? "" : "fixture-owner-access",
          CF_ACCESS_CLIENT_ID: "fixture-service-id", CF_ACCESS_CLIENT_SECRET: "fixture-service-secret" } })
      let output = ""; child.stdout.on("data", b => { output += b }); child.stderr.on("data", b => { output += b })
      child.on("error", reject); child.on("close", code => resolve({ code, output }))
    })
    const doctor = await run(["doctor"])
    assert.equal(doctor.code, 0, doctor.output)
    assert.deepEqual(JSON.parse(doctor.output), { schemaVersion: 1, ok: true, command: "doctor", host: new URL(origin).origin, dispatched: false })
    assert.doesNotMatch(doctor.output, /fixture-owner-access|fixture-service-secret/)
    // Discovery runs here, even with a signed-in host.
    const list = await run(["list"])
    assert.equal(list.code, 0, list.output)
    assert.deepEqual(JSON.parse(list.output).targets, ["build", "test"])
    assert.equal(capabilityReads, 1)
    enrolled = false
    const old = await run(["doctor"]); assert.equal(old.code, 3, old.output)
    assert.equal(JSON.parse(old.output).error.code, "CI_REMOTE_AUTH_REQUIRED")
    enrolled = true; allowed = false
    const denied = await run(["doctor"])
    assert.equal(denied.code, 3, denied.output)
    assert.equal(JSON.parse(denied.output).error.code, "CI_REMOTE_AUTH_REQUIRED")
    allowed = true
    const service = await run(["doctor"], true)
    assert.equal(service.code, 0, service.output)
    assert.doesNotMatch(service.output, /fixture-service-secret|fixture-owner-access/)
    // A GitHub Actions job without OIDC signs in with the host's service token (the Actions bridge).
    const actions = await run(["doctor"], true, true)
    assert.equal(actions.code, 0, actions.output)
    assert.deepEqual([...new Set(paths)], ["/demo/capabilities"])
  } finally {
    server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()))
    await rm(directory, { recursive: true, force: true })
  }
})
