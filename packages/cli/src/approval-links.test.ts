import assert from "node:assert/strict"
import test from "node:test"
import { fileURLToPath } from "node:url"
import * as CI from "@effect-ci/ci"
import * as Effect from "effect/Effect"
import { startApprovalLinks } from "./approval-links.ts"
import { environmentApprovalHandler } from "./approvals.ts"

const example = fileURLToPath(new URL("../../../examples/approve-from-phone", import.meta.url))

interface Push { readonly title: string; readonly actions?: ReadonlyArray<{ readonly label: string; readonly url: string; readonly method: string }> }

/** Runs the example with its links served locally; ntfy.sh is answered here, the links are real HTTP. */
const runExample = async (environment: NodeJS.ProcessEnv) => {
  process.env.NTFY_TOPIC = "test-topic"
  const { default: workflow } = await import(new URL("../../../examples/approve-from-phone/.agents/ci.ts", import.meta.url).href) as { readonly default: CI.Workflow<unknown> }
  const pushes: Array<Push> = []
  const events: Array<CI.RunEvent> = []
  const original = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    if (String(input) === "https://ntfy.sh") {
      pushes.push(JSON.parse(String(init?.body)))
      return Response.json({ id: "1" })
    }
    return original(input, init)
  }
  const links = startApprovalLinks(environment)
  const error = console.error
  console.error = () => {}
  const run = CI.runPromise(workflow.pipe(CI.provide(CI.notifier("seen", (event) => { events.push(event) }))), {
    output: "silent",
    // The example deploys only from main.
    event: CI.Event.Push({ ref: "refs/heads/main", raw: { provider: "local" } }),
    source: { checkout: Effect.sync(() => CI.Workspace.local(example)) },
    approval: environmentApprovalHandler(environment, undefined, "ci run", () => links),
    secrets: { resolve: (name) => Effect.fail(new CI.SecretError(name)) },
  })
  const settled = run.then(() => "passed", (cause: unknown) => cause instanceof Error ? cause.message : String(cause))
  const restore = () => {
    globalThis.fetch = original
    console.error = error
  }
  while (!pushes.some((push) => push.actions)) await new Promise((resolve) => setTimeout(resolve, 10))
  const [approve, reject] = pushes.find((push) => push.actions)!.actions!
  return { pushes, events, approve: approve!, reject: reject!, settled, restore, close: async () => (await links).close() }
}

test("one tap on ntfy's Approve continues the run; a preview, a replay and a forged link never answer", async () => {
  const run = await runExample({})
  try {
    assert.deepEqual(run.pushes.map(({ title }) => title), ["⏸ ci: Ship it?"])
    assert.deepEqual([run.approve.label, run.approve.method, run.reject.label], ["Approve", "POST", "Reject"])

    // A link preview (or an unfurler) only sees the question.
    const preview = await fetch(run.approve.url)
    assert.equal(preview.status, 200)
    assert.match(await preview.text(), /<h1>Ship it\?<\/h1>.*ci · deploy.*<button>Approve<\/button>/s)
    assert.equal(run.events.some((event) => event._tag === "ApprovalResolved"), false)

    const [payload, signature] = new URL(run.approve.url).pathname.split("/").at(-1)!.split(".")
    const forged = new URL(run.approve.url)
    forged.pathname = `/approvals/${Buffer.from(Buffer.from(payload!, "base64url").toString().replace(/"expires":\d+/, '"expires":9999999999999')).toString("base64url")}.${signature}`
    assert.equal((await fetch(forged, { method: "POST" })).status, 404)

    // The tap: ntfy POSTs the action's URL.
    const tap = await fetch(run.approve.url, { method: "POST" })
    assert.equal(tap.status, 200)
    assert.match(await tap.text(), /Approved: Ship it\?.*The run continues/s)
    assert.equal(await run.settled, "passed")
    assert.deepEqual(run.events.filter((event) => event._tag === "ApprovalResolved").map(({ decision, actor }) => ({ decision, actor })),
      [{ decision: "approved", actor: "ntfy" }])
    assert.equal(run.pushes.at(-1)?.title, "ci: ✓ passed")

    // Replays: the same tap again, or the other button.
    assert.equal((await fetch(run.approve.url, { method: "POST" })).status, 410)
    assert.equal((await fetch(run.reject.url, { method: "POST" })).status, 410)
  } finally {
    run.restore()
    await run.close()
  }
})

test("an expired link is refused, and the run stops waiting for it", async () => {
  const run = await runExample({ EFFECT_CI_APPROVAL_LINK_TTL_MS: "300" })
  try {
    assert.match(await run.settled, /deploy was not answered: its approval links expired/)
    // The run's timer may fire a millisecond before the link's own time is up.
    await new Promise(resolve => setTimeout(resolve, 50))
    const late = await fetch(run.approve.url, { method: "POST" })
    assert.equal(late.status, 410)
    assert.match(await late.text(), /This approval link expired/)
  } finally {
    run.restore()
    await run.close()
  }
})
