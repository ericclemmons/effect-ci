import assert from "node:assert/strict"
import { spawn, execFileSync } from "node:child_process"
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createServer } from "node:http"
import { fileURLToPath } from "node:url"
import test from "node:test"

test("an OIDC-enrolled project runs here; doctor checks the host with refreshed workload identity", async () => {
  const directory = mkdtempSync(join(tmpdir(), "workload-doctor-"))
  let origin = "", identities = 0
  const paths: string[] = []
  const server = createServer((request, response) => {
    const url = new URL(request.url!, origin)
    paths.push(url.pathname)
    if (url.pathname === "/github-identity") {
      assert.equal(url.searchParams.get("audience"), origin)
      assert.equal(request.headers.authorization, "Bearer github-request-token")
      response.end(JSON.stringify({ value: `job-identity-${++identities}` }))
      return
    }
    assert.match(request.headers.authorization!, /^Bearer job-identity-\d+$/)
    assert.equal(request.headers["cf-access-token"], undefined)
    if (url.pathname === "/api/oidc/repositories") {
      response.end(JSON.stringify({ issuer: origin, repository: "owner/project", enabled: true }))
    } else {
      assert.equal(url.pathname, "/api/capabilities")
      response.end(JSON.stringify({ protocol: "effect-ci-remote-v1", targets: [], targetDiscovery: "project", authentication: ["github-oidc"] }))
    }
  })
  try {
    for (const args of [["init", "-q"], ["config", "user.name", "OIDC proof"], ["config", "user.email", "oidc@example.invalid"], ["remote", "add", "origin", "https://github.com/owner/project.git"]]) execFileSync("git", args, { cwd: directory })
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
    const address = server.address()
    assert.ok(address && typeof address !== "string")
    origin = `http://127.0.0.1:${address.port}`
    writeFileSync(join(directory, "package.json"), JSON.stringify({ name: "project", version: "0.0.0", scripts: {
      build: "node -e \"require('node:fs').writeFileSync('built.txt', 'here')\"" } }))
    writeFileSync(join(directory, "package-lock.json"), JSON.stringify({ name: "project", version: "0.0.0",
      lockfileVersion: 3, packages: { "": { name: "project", version: "0.0.0" } } }))
    mkdirSync(join(directory, ".cloudflare/ci"), { recursive: true })
    writeFileSync(join(directory, ".cloudflare/ci/oidc.json"), JSON.stringify({ issuer: origin, repository: "owner/project" }))
    execFileSync("git", ["add", "."], { cwd: directory })
    execFileSync("git", ["commit", "-qm", "fixture"], { cwd: directory })
    const env: NodeJS.ProcessEnv = { ...process.env, EFFECT_CI_REMOTE_TOKEN: "legacy-must-not-leak", CF_ACCESS_TOKEN: "access-must-not-leak", ACTIONS_ID_TOKEN_REQUEST_URL: origin + "/github-identity", ACTIONS_ID_TOKEN_REQUEST_TOKEN: "github-request-token" }
    delete env.EFFECT_CI_OIDC_TOKEN
    delete env.EFFECT_CI_REMOTE_URL
    const run = (args: string[]) => new Promise<{ code: number | null; output: string }>((resolve, reject) => {
      const [command] = args
      const child = spawn(process.execPath, [fileURLToPath(new URL("./effect-ci.ts", import.meta.url)), ...args, ...(command === "oidc" ? [] : ["--format=json"])], { cwd: directory, env })
      let output = ""
      child.stdout.on("data", chunk => { output += chunk })
      child.stderr.on("data", chunk => { output += chunk })
      child.on("error", reject)
      child.on("exit", code => resolve({ code, output }))
    })
    const enabled = await run(["oidc", "--service", origin])
    assert.equal(enabled.code, 0, enabled.output)
    assert.ok(paths.includes("/api/oidc/repositories"))
    assert.equal(execFileSync("git", ["status", "--porcelain"], { cwd: directory, encoding: "utf8" }), "")
    const doctor = await run(["doctor"])
    assert.equal(doctor.code, 0, doctor.output)
    assert.equal(JSON.parse(doctor.output).host, origin)
    assert.doesNotMatch(doctor.output, /job-identity|must-not-leak|github-request-token/)
    const before = paths.length
    const result = await run(["run", "build"])
    assert.equal(result.code, 0, result.output)
    assert.equal(readFileSync(join(directory, "built.txt"), "utf8"), "here")
    assert.equal(paths.length, before, "an enrolled project's run never contacts the host")
    const remote = await run(["run", "build", "--remote"])
    assert.equal(remote.code, 2, remote.output)
    assert.match(JSON.parse(remote.output).error.message, /^Unknown option '--remote'/)
    assert.equal(paths.length, before)
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()))
    rmSync(directory, { recursive: true, force: true })
  }
})
