import assert from "node:assert/strict"
import { realpathSync } from "node:fs"
import { createRequire } from "node:module"
import test from "node:test"

test("separate Worker requests coordinate through SQLite without releasing a newer owner", { timeout: 30000 }, async () => {
  const require = createRequire(import.meta.url)
  const plugin = realpathSync(new URL("../../../apps/effect-ci/node_modules/@cloudflare/vite-plugin", import.meta.url))
  const { build } = require(require.resolve("esbuild", { paths: [plugin] }))
  const { Miniflare } = require(require.resolve("miniflare", { paths: [plugin] }))
  const { outputFiles: [module] } = await build({ stdin: {
    resolveDir: new URL(".", import.meta.url).pathname, loader: "ts", contents: `
      import { stepCoordinator } from "./step-group.ts"
      import * as Effect from "effect/Effect"
      export { StepGroup } from "./step-group.ts"
      export default {
        async fetch(request, env, ctx) {
          const { repository, ticket } = await request.json()
          const coordinator = stepCoordinator(ctx.exports.StepGroup, repository)
          return Response.json(await Effect.runPromise(ticket.operation === "runs"
            ? coordinator.runs("production") : coordinator.update("production", ticket)))
        }
      }
    `,
  }, bundle: true, write: false, format: "esm", target: "esnext", conditions: ["workerd", "import"], external: ["cloudflare:*", "node:*"] })
  const runtime = new Miniflare({ workers: [{ config: {
    name: "step-group-test", compatibilityDate: "2026-10-07", compatibilityFlags: ["nodejs_compat"],
    manifest: { mainModule: "index.js", modules: { "index.js": { type: "esm", contents: module.text } } },
    exports: { StepGroup: { type: "durable-object", storage: "sqlite" } },
  } }] })
  const send = async (id: string, operation: string, repository = "site") => {
    const response = await runtime.dispatchFetch("https://example.invalid", {
      method: "POST", body: JSON.stringify({ repository, ticket: { id, operation, ref: `refs/heads/${id}` } }),
    })
    assert.equal(response.status, 200)
    return response.json()
  }
  try {
    assert.equal(await send("a", "enter"), "running")
    assert.equal(await send("b", "enter"), "waiting")
    assert.equal(await send("c", "enter", "other"), "running")
    assert.deepEqual(await send("", "runs"), [
      { id: "a", ref: "refs/heads/a", status: "running" }, { id: "b", ref: "refs/heads/b", status: "waiting" }])
    assert.equal(await send("a", "cancel"), "canceled")
    assert.equal(await send("a", "read"), "canceled")
    assert.deepEqual(await send("", "runs"), [{ id: "b", ref: "refs/heads/b", status: "waiting" }])
    await send("a", "leave")
    assert.equal(await send("b", "read"), "running")
    // A stale leave from the old owner does not release the new one.
    await send("a", "leave")
    assert.equal(await send("b", "read"), "running")
  } finally {
    await runtime.dispose()
  }
})
