import assert from "node:assert/strict"
import test from "node:test"
import { cloudflareLogin } from "../cloudflare-login.ts"

const respond = (routes: Record<string, unknown>) => {
  const original = globalThis.fetch
  globalThis.fetch = (async (url: string | URL) => {
    const path = new URL(url).pathname.replace("/client/v4", "")
    return path in routes ? Response.json({ result: routes[path] }) : new Response("", { status: 403 })
  }) as typeof fetch
  return () => { globalThis.fetch = original }
}

test("setup takes the account and operator email from the Cloudflare login", async () => {
  const restore = respond({ "/user": { email: "me@example.com" }, "/accounts": [{ id: "a1", name: "Mine" }] })
  try {
    assert.deepEqual(await cloudflareLogin({ CLOUDFLARE_API_TOKEN: "t" }), { token: "t", accountId: "a1", email: "me@example.com" })
    assert.equal((await cloudflareLogin({ CLOUDFLARE_API_TOKEN: "t", CLOUDFLARE_ACCOUNT_ID: "a2" })).accountId, "a2")
  } finally { restore() }
})

test("setup asks to choose between several accounts", async () => {
  const restore = respond({ "/accounts": [{ id: "a1", name: "One" }, { id: "a2", name: "Two" }] })
  try {
    await assert.rejects(cloudflareLogin({ CLOUDFLARE_API_TOKEN: "t" }), /Set CLOUDFLARE_ACCOUNT_ID to one of: a1 \(One\), a2 \(Two\)/)
  } finally { restore() }
})

test("setup fails fast with one instruction when cf is not logged in", async () => {
  await assert.rejects(cloudflareLogin({ CLOUDFLARE_AUTH_PROFILE: "effect-ci-test-missing-profile" }), /^Error: Not logged in to Cloudflare\. Run `cf auth login`, then `ci setup` again\. No `cf` yet\? npm install --global cf$/)
})
