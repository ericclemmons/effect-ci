import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import * as Effect from "effect/Effect"
import * as Redacted from "effect/Redacted"
import * as CI from "./index.ts"
import { ReadStepsAhead, type StepAhead } from "./internal.ts"
import * as Discord from "./discord.ts"
import * as GoogleChat from "./google-chat.ts"
import { NotifierSecrets, Notifier, RunEvent, type NotifierLayer } from "./notify.ts"
import * as Slack from "./slack.ts"
import { localRunEnv } from "./local-run-env.test-support.ts"

const example = fileURLToPath(new URL("../../../examples/notifications", import.meta.url))
const cli = fileURLToPath(new URL("../../cli/src/effect-ci.ts", import.meta.url))

const final = [
  "effect-ci-notifications-fixture: ✓ passed",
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
  // The example posts to discord.com: here, that is this server.
  const directory = mkdtempSync(join(tmpdir(), "effect-ci-notify-")), discord = join(directory, "discord.mjs")
  writeFileSync(discord, `const real = fetch; globalThis.fetch = (input, init) => real(String(input).replace("https://discord.com", "http://127.0.0.1:${port}"), init)`)
  try {
    // --force: an earlier run of this shared example would replay every step.
    const run = spawn(process.execPath, [cli, "run", "--force", "--format=text"], {
      cwd: example,
      env: {
        ...localRunEnv(),
        // The example deploys only from main.
        GITHUB_REF: "refs/heads/main",
        AI_AGENT: "",
        CI: "",
        NODE_OPTIONS: `--import ${discord}`,
        DISCORD_TOKEN: "token",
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
      "POST /api/webhooks/123/token?wait=true",
      "PATCH /api/webhooks/123/token/messages/42",
    ])
    assert.ok(requests.slice(1).every(({ method }) => method === "PATCH"))
    assert.deepEqual(lines(requests.at(-1)?.content), lines(final))
  } finally {
    server.close()
    rmSync(directory, { recursive: true, force: true })
  }
})

test("Discord and Google Chat take the address without its secret part, and say so, without showing it, when it has one", async () => {
  const sent: Array<string> = [], original = globalThis.fetch
  globalThis.fetch = async (input) => { sent.push(String(input)); return Response.json({ id: "42" }) }
  const post = (layer: NotifierLayer, value?: string) => Effect.runPromise(Effect.gen(function* () {
    yield* (yield* Notifier).notify(RunEvent.Finished({ workflow: "ci", conclusion: "success" }))
  }).pipe(Effect.provide(layer), Effect.provideService(NotifierSecrets, { resolve: (name) => Effect.succeed(Redacted.make(value ?? `placeholder-${name}`)) }),
    Effect.match({ onSuccess: () => "posted", onFailure: String })))
  try {
    assert.equal(await post(Discord.layer({ webhook: "https://discord.com/api/webhooks/123/" })), "posted")
    assert.equal(await post(GoogleChat.layer({ webhook: "https://chat.googleapis.com/v1/spaces/A/messages?key=k" })), "posted")
    assert.deepEqual(sent, ["https://discord.com/api/webhooks/123/placeholder-DISCORD_TOKEN?wait=true",
      "https://chat.googleapis.com/v1/spaces/A/messages?key=k&token=placeholder-GOOGLE_CHAT_TOKEN&messageReplyOption=REPLY_MESSAGE_FALLBACK_TO_NEW_THREAD"])
    for (const [layer, name] of [[Discord.layer({ webhook: "https://discord.com/api/webhooks/123/canary" }), "DISCORD_TOKEN"],
      [GoogleChat.layer({ webhook: "https://chat.googleapis.com/v1/spaces/A/messages?key=k&token=canary" }), "GOOGLE_CHAT_TOKEN"]] as const) {
      const said = await post(layer)
      assert.match(said, new RegExp(`the secret ${name}`))
      assert.doesNotMatch(said, /canary/)
    }
    assert.equal(sent.length, 2)
    for (const copied of ["a%3D", "a="]) {
      await post(GoogleChat.layer({ webhook: "https://chat.googleapis.com/v1/spaces/A/messages?key=k" }), copied)
      assert.match(sent.at(-1)!, /&token=a%3D&/, `a token copied as ${copied}`)
    }
  } finally {
    globalThis.fetch = original
  }
})

test("Slack gets the run card: a summary with progress and source, and a threaded step list with approval buttons", async () => {
  // A URL, not a literal path: the SDK's declaration build must not compile the example.
  const { default: workflow } = await import(new URL("../../../examples/notifications/.agents/ci.ts", import.meta.url).href) as { readonly default: CI.Workflow<unknown> }
  // As the CLI reads them, from the file's text.
  const { stepsAhead } = await import(new URL("../../cli/src/steps-ahead.ts", import.meta.url).href) as
    { readonly stepsAhead: (entry: string, targets: ReadonlyArray<string>) => (event: CI.Event) => ReadonlyArray<StepAhead> | undefined }
  const calls: Array<{ readonly method: string; readonly body: Record<string, any>; readonly auth: string | null }> = []
  const original = globalThis.fetch
  let replies = 0
  globalThis.fetch = async (input, init) => {
    const url = String(input)
    const body = JSON.parse(String(init?.body))
    if (url.startsWith("https://slack.com/api/")) {
      calls.push({ method: url.slice("https://slack.com/api/".length), body, auth: new Headers(init?.headers).get("authorization") })
      // The root message, then its one thread reply.
      const ts = body.ts ?? (body.thread_ts ? `1765900000.00020${replies++}` : "1765900000.000100")
      return Response.json({ ok: true, channel: "C0DEPLOYS", ts })
    }
    return Response.json({ id: "1" })
  }
  const sha = "0123456789abcdef0123456789abcdef01234567"
  const text = (blocks: ReadonlyArray<any>) => blocks.map(block => block.text?.text ?? block.elements?.map((element: any) => element.text?.text ?? element.text).join(" ") ?? "").join("\n")
  const updates: Array<string> = []
  try {
    await Effect.runPromise(CI.run(workflow.pipe(CI.provide()), {
      output: "silent",
      event: CI.Event.Push({ ref: "refs/heads/main", sha, source: { kind: "git", repository: "https://github.com/acme/shop.git", revision: sha },
        raw: { provider: "github" } }),
      detailsUrl: "https://github.com/acme/shop/actions/runs/42",
      source: { checkout: Effect.sync(() => CI.Workspace.local(example)) },
      approval: {
        links: () => Effect.succeed({ approve: "https://approve.example/approvals/yes", reject: "https://approve.example/approvals/no" }),
        // What the thread shows while the question waits.
        request: () => Effect.sync(() => {
          updates.push(text([...calls].reverse().find(call => call.body.ts === "1765900000.000200")!.body.blocks))
          return { decision: "approved" as const, actor: "eric" }
        }),
      },
      secrets: {
        resolve: (name) => name === "SLACK_BOT_TOKEN"
          ? Effect.succeed(Redacted.make("xoxb-test"))
          : Effect.fail(new CI.SecretError(name)),
      },
    }).pipe(Effect.provideService(ReadStepsAhead, stepsAhead(`${example}/.agents/ci.ts`, []))))
  } finally {
    globalThis.fetch = original
  }

  assert.ok(calls.every(({ auth }) => auth === "Bearer xoxb-test"))
  // One summary message, posted once and then updated.
  const root = calls.filter(({ body }) => !body.thread_ts && body.ts !== "1765900000.000200")
  assert.deepEqual({ method: root[0]?.method, channel: root[0]?.body.channel, text: root[0]?.body.text },
    { method: "chat.postMessage", channel: "#deploys", text: "► ci · Preparing" })
  assert.ok(root.slice(1).every(({ method, body }) => method === "chat.update" && body.channel === "C0DEPLOYS" && body.ts === "1765900000.000100"))
  assert.deepEqual(root.at(-1)?.body.blocks, [
    { type: "section", text: { type: "mrkdwn", text: "*✓ ci · deploy · 4 steps done*", verbatim: true } },
    { type: "context", elements: [{ type: "mrkdwn", verbatim: true, text:
      `<https://github.com/acme/shop|acme/shop>@<https://github.com/acme/shop/commit/${sha}|0123456> • <https://github.com/acme/shop/actions/runs/42|Dashboard>` }] },
  ])
  assert.ok(root.some(({ body }) => body.text === "∗ ci · Ship it? · Awaiting review · 2 steps done"))
  // One thread reply under it, also updated in place.
  const thread = calls.filter(({ body }) => body.thread_ts || body.ts === "1765900000.000200")
  assert.equal(thread.filter(({ method }) => method === "chat.postMessage").length, 1)
  assert.equal(thread[0]?.body.thread_ts, "1765900000.000100")
  // While it waits: the step list, the question and its buttons.
  assert.equal(updates.length, 1)
  const shown = updates[0]!.split("\n")
  for (const line of ["1. ✅ lint", "2. ✅ build", "3. ⏳ *Ship it?* — waiting", "4. ○ deploy", "Ship it?", "Lint and build passed.", "Approve Reject"])
    assert.ok(shown.includes(line), `${line} in\n${updates[0]}`)
  // The first reply already has every step, in the workflow's order.
  assert.deepEqual(thread[0]?.body.blocks[0].text.text.split("\n").filter(Boolean), ["1. ○ lint", "2. ○ build", "3. ○ Ship it?", "4. ○ deploy"])
  const waiting = calls.find(({ body }) => body.blocks?.some((block: any) => block.type === "actions"))!
  assert.deepEqual(waiting.body.blocks.find((block: any) => block.type === "actions"), {
    type: "actions", block_id: "approval:deploy", elements: [
      { type: "button", text: { type: "plain_text", text: "Approve" }, style: "primary", url: "https://approve.example/approvals/yes?via=slack" },
      { type: "button", text: { type: "plain_text", text: "Reject" }, style: "danger", url: "https://approve.example/approvals/no?via=slack" },
    ] })
  const last = thread.at(-1)!.body
  assert.deepEqual(lines(last.text), lines(final.replace("effect-ci-notifications-fixture:", "ci:").replace("✓ Ship it? approved", "✓ Ship it? approved by eric")))
  assert.deepEqual(last.blocks.map((block: any) => block.type), ["section"])
  assert.deepEqual(last.blocks[0].text.text.split("\n").filter(Boolean),
    ["1. ✅ lint", "2. ✅ build", "3. ✅ Ship it? by eric — approved", "4. ✅ deploy"])
})

test("the Slack step list shows what is still to come, two questions of a run, what this event skips and what a failure left out", async () => {
  const work = (id: string, command = "true") => CI.step(id, function* () {
    const source = yield* CI.Source
    yield* (yield* source.checkout()).exec(command)
  })
  const all: ReadonlyArray<StepAhead> = [{ step: "test" }, { question: "Ship it?" }, { step: "deploy" }, { step: "smoke" }, { question: "Announce it?" }, { step: "announce" }, { step: "tag", skipped: true }]
  const lists = async (smoke: string, known?: ReadonlyArray<StepAhead>, twice = false) => {
    const seen: Array<string> = [], sent = new Map<string, string>(), original = globalThis.fetch
    globalThis.fetch = async (_, init) => {
      const { blocks, ts, text } = JSON.parse(String(init?.body)), content = JSON.stringify([ts, text, blocks])
      assert.notEqual(content, sent.get(ts), "the same message is not sent again")
      sent.set(ts, content)
      const [list] = blocks as ReadonlyArray<{ readonly text: { readonly text: string } }>
      if (/^1\. /.test(list!.text.text)) seen.push(list!.text.text.trim())
      return Response.json({ ok: true, channel: "C1", ts: ts ?? String(sent.size) })
    }
    const deploy = CI.step("deploy", function* () {
      yield* CI.approval({ title: "Ship it?" })
      if (twice) yield* CI.approval({ title: "Really?" })
    })
    try {
      await Effect.runPromise(Effect.exit(CI.run(CI.workflow("ci", function* () {
        yield* work("test")
        yield* deploy
        yield* work("smoke", smoke)
        yield* CI.approval({ title: "Announce it?" })
        yield* work("announce")
        yield* work("tag").pipe(CI.when(CI.Condition.ref("refs/tags/v1")))
      }).pipe(CI.provide(Slack.layer({ channel: "#deploys" }))), {
        output: "silent", force: true, event: CI.Event.Push({ ref: "refs/heads/main", raw: { provider: "github" } }),
        source: { checkout: Effect.sync(() => CI.Workspace.local(example)) },
        approval: { request: () => Effect.succeed({ decision: "approved" as const }) },
        secrets: { resolve: () => Effect.succeed(Redacted.make("xoxb-test")) },
      }).pipe(Effect.provideService(ReadStepsAhead, () => known))))
    } finally { globalThis.fetch = original }
    return seen
  }
  const green = await lists("true", all)
  assert.equal(green[0], "1. ○ test\n2. ○ Ship it?\n3. ○ deploy\n4. ○ smoke\n5. ○ Announce it?\n6. ○ announce\n7. ➖ tag — skipped")
  assert.ok(green.includes("1. ✅ test\n2. ✅ Ship it? — approved\n3. ✅ deploy\n4. ▶️ *smoke* — running\n5. ○ Announce it?\n6. ○ announce\n7. ➖ tag — skipped"), green.join("\n\n"))
  assert.equal(green.at(-1), "1. ✅ test\n2. ✅ Ship it? — approved\n3. ✅ deploy\n4. ✅ smoke\n5. ✅ Announce it? — approved\n6. ✅ announce\n7. ➖ tag — skipped")
  const red = await lists("false", all)
  assert.equal(red.at(-1), "1. ✅ test\n2. ✅ Ship it? — approved\n3. ✅ deploy\n4. ❌ smoke — failed\n5. ➖ Announce it? — skipped\n6. ➖ announce — skipped\n7. ➖ tag — skipped")
  // What isn't known shows when it comes, before what is still to come. Without a list, each line comes with its event.
  const part = await lists("true", [{ step: "test" }, { step: "deploy" }, { step: "announce" }], true)
  assert.equal(part[0], "1. ○ test\n2. ○ deploy\n3. ○ announce")
  assert.ok(part.includes("1. ✅ test\n2. ✅ Ship it? — approved\n3. ✅ Really? — approved\n4. ✅ deploy\n5. ▶️ *smoke* — running\n6. ○ announce"), part.join("\n\n"))
  const none = await lists("true")
  assert.equal(none[0], "1. ▶️ *test* — running")
  assert.equal(none.at(-1), green.at(-1))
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
  assert.deepEqual(healthy, ["Started", "StepStarted", "StepFinished", "Finished"])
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
