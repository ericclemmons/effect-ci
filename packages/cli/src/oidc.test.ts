import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { runOidc } from "./oidc.ts"

test("a deployment gets a temporary credential, which is revoked when its command fails", async () => {
  const root = mkdtempSync(join(tmpdir(), "effect-ci-oidc-"))
  const previousFetch = globalThis.fetch
  const previous = { ...process.env }
  const previousExit = process.exitCode
  const calls: string[] = []
  let unrevoked = false
  try {
    process.env.EFFECT_CI_REMOTE_URL = "https://ci.example.com"
    delete process.env.GITHUB_ACTIONS
    delete process.env.EFFECT_CI_OIDC_TOKEN
    delete process.env.ACTIONS_ID_TOKEN_REQUEST_URL
    delete process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN
    globalThis.fetch = async (input, init) => {
      const url = String(input)
      calls.push(url)
      const headers = new Headers(init?.headers)
      if (url.endsWith("/token")) {
        assert.equal(headers.get("authorization"), "Bearer hosted-identity")
        assert.deepEqual(JSON.parse(String(init?.body)), { worker: "*", scopes: ["workers:edit"] })
        return Response.json({ token: "temporary-deploy-token", accountId: "a".repeat(32), receipt: "revoke-receipt" })
      }
      assert.equal(headers.get("authorization"), "Bearer revoke-receipt")
      return Response.json({ revoked: !unrevoked }, { status: unrevoked ? 503 : 200 })
    }
    await assert.rejects(runOidc([], root), /Provide a deploy command/)
    await assert.rejects(runOidc(["--service", "https://ci.example.com"], root), /--service/)
    process.env.EFFECT_CI_OIDC_TOKEN = "hosted-identity"
    await runOidc(["--", process.execPath, "-e", "if(process.env.CLOUDFLARE_API_TOKEN !== 'temporary-deploy-token' || process.env.EFFECT_CI_OIDC_TOKEN) process.exit(99); process.exit(7)"], root)
    assert.equal(process.exitCode, 7)
    assert.deepEqual(calls.map((url) => new URL(url).pathname), ["/token", "/revoke"])
    unrevoked = true
    await assert.rejects(runOidc(["--", "no-such-command"], root), /ENOENT/, "not the revocation, which fails too")
    await assert.rejects(runOidc(["--", process.execPath, "-e", ""], root), /Token revocation failed/)
  } finally {
    globalThis.fetch = previousFetch
    process.env = previous
    process.exitCode = previousExit
    rmSync(root, { recursive: true, force: true })
  }
})

test("OIDC command help works outside a Git repository", async () => {
  await runOidc(["--help"], tmpdir())
})
