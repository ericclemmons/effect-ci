// A waiting approval answered by the event itself, as Cloudflare's dashboard sends it, in a real Workflow (Miniflare).
import assert from "node:assert/strict"
import { realpathSync } from "node:fs"
import { createRequire } from "node:module"
import test from "node:test"
import * as CIInternal from "@effect-ci/ci/internal"
import { approvalAnswer, approvalEventType } from "./worker.ts"

const require = createRequire(import.meta.url)
const plugin = realpathSync(new URL("../../../apps/effect-ci/node_modules/@cloudflare/vite-plugin", import.meta.url))
const { Miniflare } = require(require.resolve("miniflare", { paths: [plugin] }))
const { build } = require(require.resolve("esbuild", { paths: [plugin] }))

// One step asks two questions: an answer to the first must never answer the second.
const worker = `
import {DurableObject} from "cloudflare:workers";
import * as CI from "@effect-ci/ci";
import * as CIInternal from "@effect-ci/ci/internal";
import {workflowEntrypoint} from "./index.ts";
export class WorkspaceContainer extends DurableObject {}
// Its machine is kept for 2 s. Saving it takes 1.5 s.
const held = CI.step("held", function* () {
  const did = [];
  yield* (yield* CI.Approval).request({ title: "Ship it?", [CIInternal.heldApproval]: { ms: 2000, here: async () => true, lost: () => {},
    save: async () => { did.push("saved"); await new Promise(resolve => setTimeout(resolve, 1500)); } } });
  yield* (yield* CI.Approval).request({ title: "Announce it?" });
  return did;
});
const deploy = CI.step("deploy web", function* () {
  const approval = yield* CI.Approval;
  const first = yield* approval.request({ title: "Ship it?" });
  const second = yield* approval.request({ title: "Announce it?" });
  return { first, second };
});
export const Run = workflowEntrypoint((_, { ref }) => CI.workflow("release", function* () { return yield* ref === "refs/heads/held" ? held : deploy; }), { cache: false });
export default { async fetch(request, env, ctx) {
  const { op, id, type, payload, ref = "refs/heads/main" } = await request.json();
  if (op === "start") {
    await ctx.exports.Run.create({ id, params: { trigger: "remote", repository: "https://github.com/acme/shop", ref, revision: "a".repeat(40) } });
    return Response.json({});
  }
  const run = await ctx.exports.Run.get(id);
  if (op === "send") { await run.sendEvent(payload === undefined ? { type } : { type, payload }); return Response.json({}); }
  const events = [], subscription = await run.subscribe();
  for (;;) {
    const next = await Promise.race([subscription.next(), new Promise(resolve => setTimeout(resolve, 200))]);
    if (!next || next.done) break;
    events.push(next.value);
  }
  return Response.json({ status: await run.status(), events });
} };`

const host = async () => {
  const bundle = await build({ stdin: { resolveDir: new URL(".", import.meta.url).pathname, loader: "ts", contents: worker },
    bundle: true, write: false, format: "esm", target: "esnext", conditions: ["workerd", "import"], external: ["cloudflare:workers", "node:*"] })
  return new Miniflare({ workers: [{ config: { name: "approval-answers", compatibilityDate: "2026-10-07", compatibilityFlags: ["nodejs_compat"],
    manifest: { mainModule: "index.js", modules: { "index.js": { type: "esm", contents: bundle.outputFiles[0].text } } },
    exports: { WorkspaceContainer: { type: "durable-object", storage: "sqlite" }, Run: { type: "workflow", name: "approval-answers-run" } },
    env: { EFFECT_CI_DETAILS_URL: { type: "text", value: "https://dash.cloudflare.com/?to=/:account/workers/workflows/my-host/instance/{id}" },
      EFFECT_CI_RUN_URL: { type: "text", value: "https://my-host.example.workers.dev/runs/{id}" } },
  } }] })
}

interface Seen { status: { status: string; output?: unknown; error?: { message: string } }; events: Array<{ type: string; stepName?: string; eventType?: string; timestamp?: number; output?: unknown }> }

test("an approval is answered by its own event: nothing in it is a yes, \"no\" is a no, anything else still waits", { timeout: 60_000 }, async t => {
  const runtime = await host()
  t.after(() => runtime.dispose())
  const call = async (body: object): Promise<Seen> => {
    const response = await runtime.dispatchFetch("https://host.invalid", { method: "POST", body: JSON.stringify(body) })
    assert.equal(response.status, 200, await response.clone().text())
    return response.json()
  }
  const until = async (id: string, what: (seen: Seen) => boolean) => {
    for (let attempt = 0; attempt < 40; attempt++) {
      const seen = await call({ op: "see", id })
      if (what(seen)) return seen
    }
    return assert.fail(`${id}: ${JSON.stringify(await call({ op: "see", id }))}`)
  }
  const waits = (seen: Seen) => seen.events.filter(event => event.type === "wait_started").map(event => event.eventType!)
  const waiting = (count: number) => (seen: Seen) => waits(seen).length === count

  await call({ op: "start", id: "yes" })
  const asked = await until("yes", waiting(1))
  const [first] = waits(asked)
  assert.match(first!, /^approve-deploy-web-[0-9a-f]{8}$/, "a person can read what it approves")
  assert.match(JSON.stringify(asked.events), /"detailsUrl":"https:\/\/my-host\.example\.workers\.dev\/runs\/yes"/, "its links go to the host's own page")
  // What `ci approve` reads: the question, open until it is answered.
  const open = (seen: Seen) => CIInternal.runQuestions(seen.events).map(({ requestId, answeredAt }) => [typeof requestId, answeredAt === undefined])
  assert.deepEqual(open(asked), [["string", true]])

  // Unclear: still the same question, and the run says so.
  await call({ op: "send", id: "yes", type: first, payload: { decision: "maybe" } })
  const still = await until("yes", waiting(2))
  assert.deepEqual(waits(still), [first, first])
  assert.deepEqual(open(still), [["string", true]])
  assert.match(JSON.stringify(still.events), /That was no answer to .*Ship it\?.* so it still waits/)

  // Sent twice, with nothing in it: the second never answers the next question.
  await call({ op: "send", id: "yes", type: first })
  await call({ op: "send", id: "yes", type: first })
  const next = await until("yes", waiting(3))
  const second = waits(next)[2]!
  assert.notEqual(second, first)
  assert.deepEqual(open(next).map(([, waits]) => waits), [false, true])
  // Once, with who gave it: what a push says about an answer from elsewhere.
  assert.deepEqual(next.events.flatMap(({ type, stepName, output }) => type === "step_completed" && stepName!.startsWith("approval:answered:") ? [(output as { answered: { decision: string; actor: string } }).answered] : [])
    .map(({ decision, actor }) => [decision, actor]), [["approved", "someone signed in to Cloudflare"]])
  await call({ op: "send", id: "yes", type: second, payload: { decision: "approved", actor: "ada" } })
  const done = await until("yes", seen => seen.status.status === "complete")
  assert.match(JSON.stringify(done.status.output), /"title":"Ship it\?","summary":"","after":0,"status":"approved".*"title":"Announce it\?","summary":"","after":0,"status":"approved"/)

  await call({ op: "start", id: "no" })
  const [question] = waits(await until("no", waiting(1)))
  await call({ op: "send", id: "no", type: question, payload: { actor: "ada" } })
  await until("no", waiting(2))
  await call({ op: "send", id: "no", type: question, payload: "no" })
  const refused = await until("no", seen => seen.status.status === "errored")
  assert.match(refused.status.error!.message, /deploy web was rejected by someone signed in to Cloudflare/)
})

test("a machine is kept for a quick answer, and one that comes while it is being saved counts once, for that question", { timeout: 60_000 }, async t => {
  const runtime = await host()
  t.after(() => runtime.dispose())
  const call = async (body: object): Promise<Seen> => (await runtime.dispatchFetch("https://host.invalid", { method: "POST", body: JSON.stringify(body) })).json()
  const until = async (id: string, what: (seen: Seen) => boolean) => {
    for (let attempt = 0; attempt < 40; attempt++) { const seen = await call({ op: "see", id }); if (what(seen)) return seen }
    return assert.fail(`${id}: ${JSON.stringify(await call({ op: "see", id }))}`)
  }
  const waits = (seen: Seen) => seen.events.filter(event => event.type === "wait_started").map(event => event.eventType!)
  for (const id of ["quick", "saving"]) {
    await call({ op: "start", id, ref: "refs/heads/held" })
    const [first] = waits(await until(id, seen => waits(seen).length === 1))
    // The machine is looked for once the time is over, and then saved.
    if (id === "saving") await until(id, seen => seen.events.some(event => event.type === "step_completed" && event.stepName?.startsWith("approval:held:")))
    // Twice: the second is no answer to the next question.
    for (const _ of [1, 2]) await call({ op: "send", id, type: first })
    const seen = await until(id, seen => waits(seen).some(type => type !== first))
    assert.deepEqual(waits(seen).filter(type => type === first).length, id === "quick" ? 1 : 2)
    await call({ op: "send", id, type: waits(seen).at(-1), payload: "yes" })
    const done = await until(id, seen => seen.status.status === "complete")
    assert.ok(done, id)
  }
})

test("only a clear yes is a yes, and a name is one short line", () => {
  const says = (payload: unknown) => approvalAnswer(payload)?.decision
  for (const yes of [undefined, null, "", " ", {}, "yes", "Approved", { decision: "approved" }]) assert.equal(says(yes), "approved", JSON.stringify(yes))
  for (const no of ["no", "No", "rejected", { decision: "rejected" }, { decision: "no" }]) assert.equal(says(no), "rejected", JSON.stringify(no))
  for (const unclear of [{ actor: "x" }, { approved: false }, { decision: "" }, { decision: null }, { decision: "maybe" }, "nope", "ok?", false, true, 0, 1, [], ["yes"]])
    assert.equal(says(unclear), undefined, JSON.stringify(unclear))
  assert.equal(approvalAnswer("yes")!.actor, "someone signed in to Cloudflare")
  assert.equal(approvalAnswer({ decision: "approved", actor: " \u001b[2J\n" })!.actor, "[2J")
  assert.equal(approvalAnswer({ decision: "approved", actor: `ada\n✓ deployed ${"x".repeat(500)}` })!.actor.length, 100)
})

test("an approval's event names its step, and two questions never share one", async () => {
  const types = await Promise.all(["hosted-ci:deploy:deploy", "hosted-ci:deploy:deploy 4f2a", "hosted-ci:deploy web:1", "hosted-ci:deploy-web:1",
    "release:1", "hosted-ci:デプロイ:1", `hosted-ci:${"long ".repeat(50)}:1`].map(approvalEventType))
  assert.deepEqual(types.map(type => type.replace(/-?[0-9a-f]{8}$/, "")), ["approve-deploy", "approve-deploy", "approve-deploy-web", "approve-deploy-web",
    "approve-release", "approve", `approve-${"long-".repeat(16).slice(0, -1)}`])
  assert.equal(new Set(types).size, types.length)
  for (const type of types) assert.match(type, /^[A-Za-z0-9_-]{1,100}$/)
})
