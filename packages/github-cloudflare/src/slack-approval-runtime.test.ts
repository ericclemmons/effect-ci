// Two questions at once, asked in Slack and answered with their buttons, in a real Workflow (Miniflare) with a fake Slack.
import assert from "node:assert/strict"
import { createHmac } from "node:crypto"
import { realpathSync } from "node:fs"
import { createRequire } from "node:module"
import test from "node:test"

const require = createRequire(import.meta.url)
const plugin = realpathSync(new URL("../../../apps/effect-ci/node_modules/@cloudflare/vite-plugin", import.meta.url))
const { Miniflare } = require(require.resolve("miniflare", { paths: [plugin] }))
const { build } = require(require.resolve("esbuild", { paths: [plugin] }))

const fixture = `
import {DurableObject} from "cloudflare:workers";
import * as CI from "@effect-ci/ci";
import {workflowEntrypoint} from "./index.ts";
import {worker} from "./worker.ts";
const messages = [];
globalThis.fetch = async (url, init) => {
  if (!String(url).startsWith("https://slack.com/api/chat.")) throw Error("Unexpected request");
  const body = JSON.parse(init.body);
  if (body.ts) Object.assign(messages.find(({ts}) => ts === body.ts), body);
  else messages.push({...body, ts: "1." + (messages.length + 1)});
  return Response.json({ ok: true, ts: body.ts ?? messages.at(-1).ts });
};
export class WorkspaceContainer extends DurableObject {}
const ship = id => CI.step(id, function* () { yield* CI.approval({ title: "Ship " + id + "?" }); });
const web = ship("web"), api = ship("api");
export const Run = workflowEntrypoint(CI.workflow("release", function* () { yield* CI.all([web, api]); }), { cache: false, slackLayout: "status-thread" });
export default { async fetch(request, env, ctx) {
  const { pathname, searchParams } = new URL(request.url), id = searchParams.get("id");
  if (pathname === "/webhooks/slack") return worker({ workflow: () => ctx.exports.Run }).fetch(request, env, ctx);
  if (pathname === "/start") { messages.length = 0; await ctx.exports.Run.create({ id, params: { trigger: "remote", repository: "https://github.com/acme/shop", ref: "refs/heads/main", revision: "a".repeat(40) } }); }
  return Response.json({ messages, status: (await (await ctx.exports.Run.get(id)).status()).status });
} };`

test("Slack asks in the run's message while it waits; each button answers its own question, and the message ends without any", { timeout: 60_000 }, async t => {
  const bundle = await build({ stdin: { resolveDir: new URL(".", import.meta.url).pathname, loader: "ts", contents: fixture },
    bundle: true, write: false, format: "esm", target: "esnext", conditions: ["workerd", "import"], external: ["cloudflare:workers", "node:*"] })
  const text = (value: string) => ({ type: "text", value })
  const runtime = new Miniflare({ workers: [{ config: { name: "slack-approval", compatibilityDate: "2026-10-07", compatibilityFlags: ["nodejs_compat"],
    manifest: { mainModule: "index.js", modules: { "index.js": { type: "esm", contents: bundle.outputFiles[0].text } } },
    exports: { WorkspaceContainer: { type: "durable-object", storage: "sqlite" }, Run: { type: "workflow", name: "slack-approval-run" } },
    env: { EFFECT_CI_PUBLIC_URL: text("https://ci.example"), EFFECT_CI_API_TOKEN: text("run-secret"), SLACK_BOT_TOKEN: text("fake"), SLACK_SIGNING_SECRET: text("slack-secret"),
      SLACK_APP_ID: text("A1"), SLACK_TEAM_ID: text("T1"), SLACK_CHANNEL_ID: text("C1"), SLACK_APPROVER_IDS: text("U1") } } }] })
  t.after(() => runtime.dispose())
  type Seen = { status: string; messages: Array<{ text: string; thread_ts?: string; blocks: Array<any> }> }
  const see = async (path: string): Promise<Seen> => (await runtime.dispatchFetch(`https://ci.example${path}`)).json()
  const until = async (id: string, what: (seen: Seen) => boolean) => {
    for (let attempt = 0; attempt < 200; attempt++) {
      const seen = await see(`/see?id=${id}`)
      if (what(seen)) return seen
      await new Promise(resolve => setTimeout(resolve, 50))
    }
    return assert.fail(JSON.stringify(await see(`/see?id=${id}`)))
  }
  const asked = ({ messages }: Seen) => (messages[0]?.blocks ?? []).filter(block => block.text?.type === "plain_text").map(block => block.text.text)
  /** Presses a button under a question, as Slack sends it. */
  const press = async ({ messages }: Seen, question: string, label: string) => {
    const blocks = messages[0]!.blocks, at = blocks.findIndex(block => block.text?.text === question)
    const { action_id, value } = blocks[at + 1].elements.find((button: any) => button.text.text === label)
    const body = new URLSearchParams({ payload: JSON.stringify({ type: "block_actions", api_app_id: "A1", team: { id: "T1" }, channel: { id: "C1" }, user: { id: "U1" }, actions: [{ action_id, value }] }) }).toString()
    const timestamp = String(Math.floor(Date.now() / 1000))
    const response = await runtime.dispatchFetch("https://ci.example/webhooks/slack", { method: "POST", body, headers: { "x-slack-request-timestamp": timestamp,
      "x-slack-signature": `v0=${createHmac("sha256", "slack-secret").update(`v0:${timestamp}:${body}`).digest("hex")}` } })
    assert.equal(response.status, 200, await response.text())
  }
  const noButtons = (messages: Seen["messages"]) => assert.ok(messages.every(({ blocks }) => blocks.every(({ type }) => type !== "actions")))

  for (const last of ["Approve", "Reject"]) {
    const id = last.toLowerCase()
    await see(`/start?id=${id}`)
    const both = await until(id, seen => asked(seen).length === 2 && seen.messages[0]!.blocks.filter(({ type }) => type === "actions").length === 2)
    assert.deepEqual(asked(both).sort(), ["Ship api?", "Ship web?"])
    noButtons(both.messages.slice(1))
    await press(both, "Ship web?", "Approve")
    const one = await until(id, seen => asked(seen).length === 1)
    assert.deepEqual(asked(one), ["Ship api?"])
    await press(one, "Ship api?", last)
    const done = await until(id, seen => ["complete", "errored"].includes(seen.status))
    assert.equal(done.status, last === "Approve" ? "complete" : "errored")
    noButtons(done.messages)
    assert.deepEqual(asked(done), [])
    assert.match(done.messages[0]!.text, last === "Approve" ? /^✓ release/ : /^✗ release · api/)
    assert.equal(done.messages.filter(({ thread_ts }) => !thread_ts).length, 1)
    assert.deepEqual(done.messages.slice(1).map(({ text }) => text.replace(/ · .*/, "")).sort(), last === "Approve" ? ["✓ api", "✓ web"] : ["✓ web", "✗ api"])
  }
})
