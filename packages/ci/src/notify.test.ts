import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import test from "node:test"
import { fileURLToPath } from "node:url"
import * as Effect from "effect/Effect"
import * as Redacted from "effect/Redacted"
import * as CI from "./index.ts"
import * as Slack from "./slack.ts"

const example = fileURLToPath(new URL("../../../examples/notifications", import.meta.url))
const cli = fileURLToPath(new URL("../../cli/src/effect-ci.ts", import.meta.url))

const final = [
  "notifications: ✓ passed",
  "✓ lint",
  "✓ build",
  "✓ Ship it? approved",
  "✓ deploy",
].join("\n")

// Lint and build run in parallel, so their lines come in either order.
const lines = (text: unknown) => String(text).split("\n").sort()

test("ci run posts the run to a Discord webhook and updates it in place", async () => {
  const requests: Array<{ readonly method: string; readonly url: string; readonly content: string }> = []
  const server = createServer((request, response) => {
    let body = ""
    request.on("data", (chunk) => { body += chunk })
    request.on("end", () => {
      requests.push({ method: request.method!, url: request.url!, content: JSON.parse(body).content })
      response.setHeader("content-type", "application/json")
      response.end(JSON.stringify({ id: "42" }))
    })
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const { port } = server.address() as AddressInfo
  try {
    // --force: an earlier run of this shared example would replay every step.
    const run = spawn(process.execPath, [cli, "run", "--force", "--format=text"], {
      cwd: example,
      env: {
        ...process.env,
        AI_AGENT: "",
        CI: "",
        DISCORD_WEBHOOK_URL: `http://127.0.0.1:${port}/api/webhooks/1/token`,
        EFFECT_CI_APPROVAL: "approved",
        SLACK_BOT_TOKEN: "",
      },
    })
    let stderr = ""
    run.stderr.on("data", (chunk) => { stderr += chunk })
    run.stdout.resume()
    const code = await new Promise((resolve) => run.on("close", resolve))

    assert.equal(code, 0, stderr)
    assert.match(stderr, /⚠ slack: SLACK_BOT_TOKEN is not set, so this run does not post to Slack/)
    assert.deepEqual(requests.map(({ method, url }) => `${method} ${url}`).slice(0, 2), [
      "POST /api/webhooks/1/token?wait=true",
      "PATCH /api/webhooks/1/token/messages/42",
    ])
    assert.ok(requests.slice(1).every(({ method }) => method === "PATCH"))
    assert.deepEqual(lines(requests.at(-1)?.content), lines(final))
  } finally {
    server.close()
  }
})

test("Slack gets one message per run, updated as steps finish", async () => {
  // A URL, not a literal path: the SDK's declaration build must not compile the example.
  const { default: workflow } = await import(new URL("../../../examples/notifications/.agents/ci.ts", import.meta.url).href) as { readonly default: CI.Workflow<unknown> }
  const calls: Array<{ readonly method: string; readonly body: Record<string, unknown>; readonly auth: string | null }> = []
  const original = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    const url = String(input)
    const body = JSON.parse(String(init?.body))
    if (url.startsWith("https://slack.com/api/")) {
      calls.push({ method: url.slice("https://slack.com/api/".length), body, auth: new Headers(init?.headers).get("authorization") })
      return Response.json({ ok: true, channel: "C0DEPLOYS", ts: "1765900000.000100" })
    }
    return Response.json({ id: "1" })
  }
  try {
    await CI.runPromise(workflow.pipe(CI.provide()), {
      output: "silent",
      source: { checkout: Effect.sync(() => CI.Workspace.local(example)) },
      approval: { request: () => Effect.succeed({ decision: "approved", actor: "eric" }) },
      secrets: {
        resolve: (name) => name === "SLACK_BOT_TOKEN"
          ? Effect.succeed(Redacted.make("xoxb-test"))
          : Effect.fail(new CI.SecretError(name)),
      },
    })
  } finally {
    globalThis.fetch = original
  }

  assert.equal(calls[0]?.method, "chat.postMessage")
  assert.deepEqual({ channel: calls[0]?.body.channel, text: calls[0]?.body.text }, { channel: "#deploys", text: "notifications: running" })
  assert.ok(calls.slice(1).every(({ method, body }) => method === "chat.update" && body.channel === "C0DEPLOYS" && body.ts === "1765900000.000100"))
  assert.ok(calls.every(({ auth }) => auth === "Bearer xoxb-test"))
  assert.deepEqual(lines(calls.at(-1)?.body.text), lines(final.replace("✓ Ship it? approved", "✓ Ship it? approved by eric")))
})

test("a failing notifier warns once, gets no more events, and never fails the run", async () => {
  const seen: Array<string> = []
  const broken = CI.notifier("broken", (event) => {
    seen.push(event._tag)
    throw new Error("down")
  })
  const healthy: Array<string> = []
  const step = CI.step("work", Effect.void)
  const workflow = CI.workflow("isolated", function* () {
    yield* step
  }).pipe(CI.provide(broken, CI.notifier("healthy", (event) => { healthy.push(event._tag) })))

  const errors: Array<string> = []
  const original = console.error
  console.error = (message: string) => { errors.push(message) }
  try {
    await CI.runPromise(workflow, { output: "silent" })
  } finally {
    console.error = original
  }

  assert.deepEqual(seen, ["Started"])
  assert.deepEqual(healthy, ["Started", "StepFinished", "Finished"])
  assert.deepEqual(errors, ["⚠ broken: notification failed, so it gets no more events this run"])
})

test("planning never notifies", async () => {
  const seen: Array<string> = []
  const workflow = CI.workflow("planned", function* () {
    yield* CI.step("work", Effect.void)
  }).pipe(CI.provide(Slack.layer({ channel: "#deploys" }), CI.notifier("seen", (event) => { seen.push(event._tag) })))

  await CI.runPromise(workflow, { mode: "plan", output: "silent" })

  assert.deepEqual(seen, [])
})
