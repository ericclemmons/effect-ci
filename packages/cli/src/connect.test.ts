// `ci connect github` as the browser drives it: the manifest goes to GitHub, GitHub comes back with a code, the App's key goes
// to the host and the browser on to the repository picker. GitHub's API is a stand-in; the local pages are real.
import assert from "node:assert/strict"
import { generateKeyPairSync } from "node:crypto"
import test from "node:test"
import { runConnect } from "./connect.ts"

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 })
const pem = privateKey.export({ type: "pkcs1", format: "pem" }).toString()

test("the first connect makes the host's App, stores it on the host, and waits for the repositories", async () => {
  const written: object[] = [], lines: string[] = []
  let page: string | undefined
  const github: typeof fetch = async input => {
    const url = String(input instanceof Request ? input.url : input)
    if (url === "https://api.github.com/app-manifests/the-code/conversions")
      return Response.json({ id: 42, slug: "effect-ci-app", pem, webhook_secret: "hook", html_url: "https://github.com/apps/effect-ci-app" })
    if (url === "https://api.github.com/app/installations") return Response.json([{ id: 9 }])
    if (url === "https://api.github.com/app/installations/9/access_tokens") return Response.json({ token: "t" })
    if (url.startsWith("https://api.github.com/installation/repositories")) return Response.json({ repositories: [{ full_name: "ada/app" }] })
    return fetch(input)
  }
  await runConnect(["github"], "text", {
    host: () => ({ name: "effect-ci-app", asked: false, origin: "https://effect-ci-app.ada.workers.dev" }),
    connected: async () => ({ origin: "https://effect-ci-app.ada.workers.dev", connected: false, write: async app => { written.push(app) } }),
    log: line => lines.push(line),
    fetch: github,
    // The browser: the form it gets, then GitHub sending it back with a code.
    open: url => void (async () => {
      page = await (await fetch(url)).text()
      const state = /state=([0-9a-f]+)/.exec(page)![1]!
      assert.equal((await fetch(`${url}created?code=the-code&state=wrong`)).status, 400, "another terminal's App is refused")
      const back = await fetch(`${url}created?code=the-code&state=${state}`, { redirect: "manual" })
      assert.equal(back.headers.get("location"), "https://github.com/apps/effect-ci-app/installations/new")
    })(),
  })
  const manifest = JSON.parse(/name="manifest" value="([^"]+)"/.exec(page!)![1]!.replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code))))
  assert.match(page!, /action="https:\/\/github.com\/settings\/apps\/new\?state=/)
  assert.deepEqual(manifest.hook_attributes, { url: "https://effect-ci-app.ada.workers.dev/events/github/webhook", active: true })
  assert.deepEqual(manifest.default_permissions, { contents: "read", statuses: "write", metadata: "read" })
  assert.equal(manifest.public, false)
  assert.deepEqual(written, [{ id: 42, slug: "effect-ci-app", privateKey: pem, webhookSecret: "hook" }])
  assert.match(lines.join("\n"), /✓ Connected ada\/app to https:\/\/effect-ci-app.ada.workers.dev/)
})

test("a host with its App already goes straight to the repository picker", async () => {
  const opened: string[] = []
  await runConnect(["github", "--name", "effect-ci-app"], "text", {
    host: asked => ({ name: asked!, asked: true }),
    connected: async () => ({ origin: "https://effect-ci-app.ada.workers.dev", connected: true, write: async () => assert.fail("nothing is written") }),
    log: () => {}, open: url => void opened.push(url),
  })
  assert.deepEqual(opened, ["https://effect-ci-app.ada.workers.dev/github/install"])
})
