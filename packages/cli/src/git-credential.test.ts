import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { helperCommand, hostToken, installGitCredentialHelper, parseCredential, runGitCredential, type TokenSources } from "./git-credential.ts"

const now = 1_800_000_000
const jwt = (exp: number) => `e30.${Buffer.from(JSON.stringify({ exp })).toString("base64url")}.sig`
const valid = jwt(now + 3600), expired = jwt(now - 10)
const origin = "https://ci.example"
const ask = (host = "ci.example", protocol = "https") => `protocol=${protocol}\nhost=${host}\npath=git/app.git\n\n`
const sources = (overrides: Partial<TokenSources> & { session?: string[] } = {}): TokenSources & { logins: string[] } => {
  const logins: string[] = []
  const sessions = overrides.session ?? [valid]
  return {
    files: { signIns: "/nonexistent/sign-ins.json", sessions: "/nonexistent" }, env: {}, configured: () => origin, now: () => now, interactive: true,
    accessToken: () => sessions.length > 1 ? sessions.shift() : sessions[0],
    login: value => { logins.push(value) },
    fetch: (async () => { throw new Error("no network") }) as unknown as typeof fetch,
    ...overrides, logins,
  }
}

test("parses Git's credential request", () => {
  assert.deepEqual(parseCredential("protocol=https\nhost=ci.example\nwwwauth[]=Basic realm=\"effect-ci\"\n\n"),
    { protocol: "https", host: "ci.example", "wwwauth[]": "Basic realm=\"effect-ci\"" })
})

test("get answers with the Access session as the password and its expiry", async () => {
  assert.equal(await runGitCredential("get", ask(), sources()),
    `username=effect-ci\npassword=${valid}\npassword_expiry_utc=${now + 3600}\n`)
})

test("get refreshes an expired session with a login, once", async () => {
  const fake = sources({ session: [expired, valid] })
  assert.match(await runGitCredential("get", ask(), fake), new RegExp(`password=${valid}`))
  assert.deepEqual(fake.logins, [origin])
  const stillExpired = sources({ session: [expired] })
  assert.equal(await runGitCredential("get", ask(), stillExpired), "", "nothing to offer: Git reports the 401")
  assert.deepEqual(stillExpired.logins, [origin])
  const unattended = sources({ session: [expired], interactive: false })
  assert.equal(await runGitCredential("get", ask(), unattended), "")
  assert.deepEqual(unattended.logins, [], "no terminal (or CI): never open a browser login")
})

test("store and erase never sign in: the Access session owns the token", async () => {
  const fake = sources()
  assert.equal(await runGitCredential("store", `${ask()}username=effect-ci\npassword=${valid}\n`, fake), "")
  assert.equal(await runGitCredential("erase", `${ask()}username=effect-ci\npassword=${valid}\n`, fake), "")
  assert.deepEqual(fake.logins, [])
})

test("a session is read from the login tool's own file from the second push on, until sign-out", async () => {
  const directory = mkdtempSync(join(tmpdir(), "effect-ci-sign-in-"))
  const files = { signIns: join(directory, "config", "sign-ins.json"), sessions: directory }
  const file = join(directory, "abc-token")
  let session: string | undefined = valid, asked = 0
  const real = { ...sources(), files, interactive: false, accessToken: () => { asked++; return session } }
  const get = () => runGitCredential("get", ask(), real)
  const answer = (token: string, exp: number) => `username=effect-ci\npassword=${token}\npassword_expiry_utc=${exp}\n`
  try {
    writeFileSync(join(directory, "other-token"), jwt(now + 99), { mode: 0o600 })
    writeFileSync(file, `${valid}\n`, { mode: 0o600 })
    assert.equal(await get(), answer(valid, now + 3600))
    assert.equal(await get(), answer(valid, now + 3600))
    assert.equal(asked, 1)
    assert.equal(statSync(files.signIns).mode & 0o777, 0o600)
    assert.deepEqual(JSON.parse(readFileSync(files.signIns, "utf8")), { [origin]: "abc-token" }, "a file name, never the token")
    await runGitCredential("get", ask("other.example"), { ...real, accessToken: () => undefined })
    assert.equal(asked, 1, "another host never gets this one's session")

    // The tool's own refresh of the same file is seen.
    session = jwt(now + 7200)
    writeFileSync(file, session, { mode: 0o600 })
    assert.equal(await get(), answer(session, now + 7200))
    assert.equal(asked, 1)

    // Refused by the host: the login tool is asked again.
    await runGitCredential("erase", `${ask()}password=${session}\n`, real)
    assert.deepEqual(JSON.parse(readFileSync(files.signIns, "utf8")), {})
    await get()
    assert.equal(asked, 2)

    // Others may read it, it expired, or it is gone after sign-out: never used.
    chmodSync(file, 0o644)
    await get()
    assert.equal(asked, 3)
    chmodSync(file, 0o600)
    writeFileSync(file, expired)
    await get()
    assert.equal(asked, 4)
    rmSync(file)
    session = undefined
    assert.equal(await get(), "", "signed out")
    assert.equal(existsSync(file), false)
  } finally { rmSync(directory, { recursive: true, force: true }) }
})

test("env credentials go only to the configured host; plain http only for localhost", async () => {
  const env = { EFFECT_CI_REMOTE_TOKEN: "api-token" }
  assert.match(await runGitCredential("get", ask(), sources({ env })), /password=api-token\n$/)
  assert.match(await runGitCredential("get", ask("other.example"), sources({ env })), new RegExp(`password=${valid}`), "another host gets its own Access session")
  assert.equal(await runGitCredential("get", ask("ci.example", "http"), sources({ env })), "")
  assert.equal(await runGitCredential("get", ask("localhost:8787", "http"), sources({ env, configured: () => "http://localhost:8787" })),
    "username=effect-ci\npassword=api-token\n")
})

test("an Access service token is exchanged for the JWT Access sets as CF_Authorization", async () => {
  const seen: Headers[] = []
  const token = await hostToken(origin, sources({
    env: { CF_ACCESS_CLIENT_ID: "id.access", CF_ACCESS_CLIENT_SECRET: "secret" },
    fetch: (async (_url: string, init: RequestInit) => {
      seen.push(new Headers(init.headers))
      return new Response("", { status: 200, headers: { "set-cookie": `CF_Authorization=${valid}; Path=/; Secure; HttpOnly` } })
    }) as unknown as typeof fetch,
  }))
  assert.equal(token, valid)
  assert.equal(seen[0]?.get("cf-access-client-id"), "id.access")
})

test("install points Git at the helper for one origin, idempotently", () => {
  const directory = mkdtempSync(join(tmpdir(), "effect-ci-git-credential-"))
  const env = { ...process.env, GIT_CONFIG_GLOBAL: join(directory, "gitconfig"), GIT_CONFIG_NOSYSTEM: "1" }
  const git = (args: ReadonlyArray<string>) => execFileSync("git", args, { env, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })
  try {
    const command = helperCommand("/usr/local/bin/node", "/opt/effect ci's/effect-ci.js")
    assert.equal(command, `!f() { test "$1" = store || '/usr/local/bin/node' '/opt/effect ci'\\''s/effect-ci.js' git-credential "$1"; }; f`)
    assert.equal(installGitCredentialHelper(`${origin}/`, command, git), true)
    assert.equal(installGitCredentialHelper(origin, command, git), false)
    assert.equal(git(["config", "--global", "--get-all", `credential.${origin}.helper`]), `\n${command}\n`)
    assert.equal(installGitCredentialHelper(origin, "!other", git), true)
    assert.equal(git(["config", "--global", "--get-all", `credential.${origin}.helper`]), "\n!other\n")
    assert.equal(git(["config", "--global", "--get-all", `http.${origin}.proactiveAuth`]), "basic\n")
    // Set up by an older CLI, without it.
    git(["config", "--global", "--unset-all", `http.${origin}.proactiveAuth`])
    assert.equal(installGitCredentialHelper(origin, "!other", git), true)
    assert.equal(git(["config", "--global", "--get-all", `http.${origin}.proactiveAuth`]), "basic\n")
    // A local host may want no sign-in at all.
    installGitCredentialHelper("http://localhost:8787", command, git)
    assert.throws(() => git(["config", "--global", "--get-all", "http.http://localhost:8787.proactiveAuth"]))
  } finally { rmSync(directory, { recursive: true, force: true }) }
})

test("git itself runs the installed helper and gets the host's token", () => {
  const directory = mkdtempSync(join(tmpdir(), "effect-ci-git-credential-"))
  const cli = fileURLToPath(new URL("./effect-ci.ts", import.meta.url))
  const env = { ...process.env, GIT_CONFIG_GLOBAL: join(directory, "gitconfig"), GIT_CONFIG_NOSYSTEM: "1",
    EFFECT_CI_REMOTE_URL: origin, EFFECT_CI_REMOTE_TOKEN: "api-token", EFFECT_CI_CONFIG: join(directory, "config.json") }
  const git = (args: ReadonlyArray<string>) => execFileSync("git", args, { env, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })
  try {
    installGitCredentialHelper(origin, helperCommand(process.execPath, cli), git)
    const filled = spawnSync("git", ["credential", "fill"], { env, input: ask(), encoding: "utf8" })
    assert.equal(filled.status, 0, filled.stderr)
    assert.match(filled.stdout, /^protocol=https\nhost=ci\.example\nusername=effect-ci\npassword=api-token\n/)
  } finally { rmSync(directory, { recursive: true, force: true }) }
})
