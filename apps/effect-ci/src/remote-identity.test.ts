import assert from "node:assert/strict"
import test from "node:test"
import { operatorRemote } from "./remote-identity.ts"

const dispatch = { repository: "https://github.com/owner/project.git", revision: "a".repeat(40), ref: "refs/heads/main" }

test("a verified operator Access session authorizes remote calls without a stored API token", async () => {
  let forwards = 0
  const response = await operatorRemote(new Request("https://ci.example.com/runs", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(dispatch) }), {}, async (req, auth) => {
    forwards++
    assert.ok(auth.EFFECT_CI_API_TOKEN)
    assert.equal(req.headers.get("authorization"), `Bearer ${auth.EFFECT_CI_API_TOKEN}`)
    return Response.json({ instanceId: "operator-run" }, { status: 202 })
  }, async () => true)
  assert.equal(response.status, 202)
  assert.equal(forwards, 1)
  for (const [headers, valid] of [[{}, false], [{ origin: "https://evil.example" }, true], [{ "sec-fetch-site": "cross-site" }, true]] as const) {
    assert.equal((await operatorRemote(new Request("https://ci.example.com/runs", { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: "{}" }), {},
      async () => { throw new Error("Must not dispatch") }, async () => valid)).status, 401)
  }
})
