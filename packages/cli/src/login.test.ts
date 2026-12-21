import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { spawnSync } from "node:child_process"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { accessLogin, readUserConfig, runLogin, writeUserConfig } from "./login.ts"
import { resolveRemote } from "./remote-config.ts"

const scratch = () => mkdtempSync(join(tmpdir(), "effect-ci-login-"))
const withEnv = async (env: Record<string, string | undefined>, body: () => Promise<void>) => {
  const saved = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]))
  for (const [key, value] of Object.entries(env)) value === undefined ? delete process.env[key] : process.env[key] = value
  try { await body() } finally {
    for (const [key, value] of Object.entries(saved)) value === undefined ? delete process.env[key] : process.env[key] = value
  }
}
const noAccessEnv = { EFFECT_CI_REMOTE_URL: undefined, CF_ACCESS_CLIENT_ID: undefined, CF_ACCESS_CLIENT_SECRET: undefined }

test("accessLogin uses cf access login and falls back to cloudflared only when cf is missing", () => {
  const calls: string[] = []
  const run = (available: ReadonlyArray<string>, status = 0) => (file: string, args: ReadonlyArray<string>) => {
    calls.push([file, ...args].join(" "))
    return available.includes(file) ? { status } : { status: null, error: new Error("spawn ENOENT") }
  }
  assert.equal(accessLogin("https://ci.example", run(["cf", "cloudflared"])), "cf")
  assert.deepEqual(calls.splice(0), ["cf access login https://ci.example"])
  assert.equal(accessLogin("https://ci.example", run(["cloudflared"])), "cloudflared")
  assert.deepEqual(calls.splice(0), ["cf access login https://ci.example", "cloudflared access login https://ci.example"])
  assert.throws(() => accessLogin("https://ci.example", run(["cf", "cloudflared"], 1)), /cf access login/)
  assert.deepEqual(calls.splice(0), ["cf access login https://ci.example"], "a failed cf login is not retried with cloudflared")
  assert.throws(() => accessLogin("https://ci.example", run([])), /Install the Cloudflare CLI/)
})

test("effect-ci login signs in, verifies the host and remembers it privately", async () => {
  const directory = scratch(), configPath = join(directory, "effect-ci", "config.json")
  try {
    await withEnv(noAccessEnv, async () => {
      const logins: string[] = [], requests: Array<{ url: string; token: string | null }> = [], helpers: string[] = []
      await runLogin(["https://ci.example/"], {
        configPath, log: () => {}, installHelper: origin => (helpers.push(origin), true),
        login: origin => { logins.push(origin); return "cf" },
        token: () => "header.payload.signature",
        fetch: (async (url: URL, init: RequestInit) => {
          requests.push({ url: String(url), token: new Headers(init.headers).get("cf-access-token") })
          return new Response("{}", { status: 200 })
        }) as typeof fetch,
      })
      assert.deepEqual(logins, ["https://ci.example"])
      assert.deepEqual(helpers, ["https://ci.example"], "plain git signs in through effect-ci from now on")
      assert.deepEqual(requests, [{ url: "https://ci.example/capabilities", token: "header.payload.signature" }])
      assert.deepEqual(readUserConfig(configPath), { remoteUrl: "https://ci.example" })
      assert.equal(statSync(configPath).mode & 0o777, 0o600)

      // No URL: reuse the remembered host.
      await runLogin([], { configPath, log: () => {}, installHelper: () => false, login: () => "cf", token: () => "header.payload.signature",
        fetch: (async () => new Response("{}")) as unknown as typeof fetch })
      assert.equal(JSON.parse(readFileSync(configPath, "utf8")).remoteUrl, "https://ci.example")
    })
  } finally { rmSync(directory, { recursive: true, force: true }) }
})

test("effect-ci login with an Access service token skips the browser and reports a rejected policy", async () => {
  const directory = scratch(), configPath = join(directory, "config.json")
  try {
    await withEnv({ ...noAccessEnv, EFFECT_CI_REMOTE_URL: "https://agents.example", CF_ACCESS_CLIENT_ID: "id", CF_ACCESS_CLIENT_SECRET: "secret" }, async () => {
      let seen: Headers | undefined
      await assert.rejects(runLogin([], { configPath, log: () => {},
        login: () => { throw new Error("must not open a browser") },
        fetch: (async (_url: URL, init: RequestInit) => { seen = new Headers(init.headers); return new Response("", { status: 403 }) }) as typeof fetch,
      }), /answered 403; check its Access policy allows this service token/)
      assert.equal(seen?.get("cf-access-client-id"), "id")
      assert.equal(seen?.get("cf-access-client-secret"), "secret")
    })
  } finally { rmSync(directory, { recursive: true, force: true }) }
})

test("login requires a host and the remembered host has the lowest precedence", async () => {
  await withEnv(noAccessEnv, async () => {
    await assert.rejects(runLogin([], { configPath: join(tmpdir(), "missing-effect-ci-config.json") }), /ci login https:\/\//)
  })
  const user = { remoteUrl: "https://remembered.example" }
  assert.equal(resolveRemote({}, undefined, undefined, user).url, "https://remembered.example")
  assert.equal(resolveRemote({}, undefined, { url: "https://project.example" }, user).url, "https://project.example")
  assert.equal(resolveRemote({ EFFECT_CI_REMOTE_URL: "https://env.example" }, undefined, undefined, user).url, "https://env.example")
  assert.throws(() => writeUserConfig({ remoteUrl: "http://insecure.example" }, join(tmpdir(), "never.json")), /HTTPS/)
})

// #839: `cf`/`cloudflared access login` print the Access JWT they fetched. It must never reach the
// terminal (or a demo recording): the sign-in URL still shows, the token doesn't.
test("ci login never prints the Access token a login tool prints, and still shows its sign-in URL", () => {
  const directory = scratch()
  try {
    const jwt = "eyJhbGciOiJSUzI1NiIsImtpZCI6ImsxIn0.eyJhdWQiOlsiYWJjIl0sImV4cCI6MTc5OTk5OTk5OX0.c2lnbmF0dXJlLXNpZ25hdHVyZS1zaWduYXR1cmU"
    // A stand-in tool: the URL, then the token split across two writes, then exit 0.
    const tool = join(directory, "tool.mjs")
    writeFileSync(tool, `process.stdout.write("Please open https://ci.example/cdn-cgi/access/cli?token=x\\n")
process.stdout.write("Successfully fetched your token:\\n\\n${jwt.slice(0, 40)}")
setTimeout(() => process.stdout.write("${jwt.slice(40)}\\n\\n"), 50)
`)
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", `
import { redactedSpawn } from ${JSON.stringify(new URL("./login.ts", import.meta.url).href)}
const status = redactedSpawn(1)(process.execPath, [${JSON.stringify(tool)}])
process.stderr.write(JSON.stringify(status))
`], { encoding: "utf8" })
    assert.deepEqual(JSON.parse(result.stderr), { status: 0 })
    assert.ok(!result.stdout.includes(jwt.slice(0, 40)) && !result.stdout.includes(jwt.slice(40)), result.stdout)
    assert.match(result.stdout, /https:\/\/ci\.example\/cdn-cgi\/access\/cli/)
    assert.match(result.stdout, /\[Access token, not shown\]/)
    // A tool that isn't installed reads as missing, so cf falls back to cloudflared.
    const missing = spawnSync(process.execPath, ["--input-type=module", "-e", `
import { redactedSpawn } from ${JSON.stringify(new URL("./login.ts", import.meta.url).href)}
process.stdout.write(String(redactedSpawn(1)("effect-ci-no-such-tool", []).error))
`], { encoding: "utf8" })
    assert.match(missing.stdout, /ENOENT/)
  } finally { rmSync(directory, { recursive: true, force: true }) }
})

test("ci login says it is waiting for the browser, and shows the sign-in link alone on a line", () => {
  const link = "https://ci.example/cdn-cgi/access/cli?aud=abc&token=x%3D"
  // What cloudflared prints on stderr, in chunks, then a question of its own.
  const tool = `process.stderr.write("A browser window should have opened at the following URL:\\n\\nhttps://ci.example/cdn")
setTimeout(() => process.stderr.write("${link.slice(22)}\\n\\nIf the browser failed to open, please visit the URL above directly in your browser."), 300)
setTimeout(() => process.stderr.write("\\nContinue? "), 400)
setTimeout(() => {}, 900)`
  const run = spawnSync(process.execPath, ["--input-type=module", "-e", `
import { redactedSpawn } from ${JSON.stringify(new URL("./login.ts", import.meta.url).href)}
redactedSpawn(1)(process.execPath, ["-e", ${JSON.stringify(tool)}])
`], { encoding: "utf8" })
  assert.deepEqual(run.stderr.split("\n").filter(Boolean),
    ["Waiting for you to sign in in the browser. If no tab opened, open this link:", link, "Continue? "])
})
