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
import type { RuntimeEvent } from "./index.ts"
import { ReadStepsAhead, type StepAhead } from "./internal.ts"
import * as Discord from "./discord.ts"
import * as GoogleChat from "./google-chat.ts"
import { makeNotifiers, NotifierSecrets, Notifier, RunEvent, type NotifierLayer } from "./notify.ts"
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

test("Slack gets one message: progress, source, and a waiting question with its buttons. Its thread gets each finished step", async () => {
  // A URL, not a literal path: the SDK's declaration build must not compile the example.
  const { default: workflow } = await import(new URL("../../../examples/notifications/.agents/ci.ts", import.meta.url).href) as { readonly default: CI.Workflow<unknown> }
  // As the CLI reads them, from the file's text.
  const { stepsAhead } = await import(new URL("../../cli/src/steps-ahead.ts", import.meta.url).href) as
    { readonly stepsAhead: (entry: string, targets: ReadonlyArray<string>) => (event: CI.Event) => ReadonlyArray<StepAhead> | undefined }
  const calls: Array<{ readonly method: string; readonly body: Record<string, any>; readonly auth: string | null }> = []
  const original = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    const url = String(input)
    if (url.startsWith("https://slack.com/api/")) {
      const { pathname, searchParams } = new URL(url), method = pathname.slice("/api/".length)
      const body = init?.body ? JSON.parse(String(init.body)) : Object.fromEntries(searchParams)
      calls.push({ method, body, auth: new Headers(init?.headers).get("authorization") })
      return Response.json({ ok: true, channel: "C0DEPLOYS", ts: body.ts ?? (body.blocks ? "1765900000.000100" : "1765900000.000200") })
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
        // What the message shows while the question waits.
        request: () => Effect.sync(() => {
          updates.push(text([...calls].reverse().find(({ body }) => body.blocks)!.body.blocks))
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
  // One message in the channel, posted once and then updated.
  const run = calls.filter(({ body }) => body.blocks)
  const context = { type: "context", elements: [{ type: "mrkdwn", verbatim: true, text:
    `<https://github.com/acme/shop|acme/shop>@<https://github.com/acme/shop/commit/${sha}|0123456> • <https://github.com/acme/shop/actions/runs/42|Dashboard>` }] }
  const title = (shown: string) => ({ type: "section", text: { type: "mrkdwn", text: `*${shown}*`, verbatim: true } })
  assert.deepEqual(run[0], { method: "chat.postMessage", auth: "Bearer xoxb-test", body: { channel: "#deploys", text: "► shop · Preparing · ▱▱▱▱ 0/4",
    blocks: [title("► shop · Preparing · ▱▱▱▱ 0/4"), context], unfurl_links: false, unfurl_media: false } })
  assert.ok(run.slice(1).every(({ method, body }) => method === "chat.update" && body.channel === "C0DEPLOYS" && body.ts === "1765900000.000100"))
  assert.ok(run.some(({ body }) => body.text === "► shop · deploy · ▰▰▰▱ 3/4" && body.blocks.length === 2))
  // While it waits: the question and its buttons.
  assert.deepEqual(updates.map(shown => shown.split("\n").filter(Boolean).filter(line => !line.startsWith("<https"))),
    [["*∗ shop · Ship it? · Awaiting review · ▰▰▱▱ 2/4*", "Ship it?", "Lint and build passed.", "Approve Reject"]])
  const waiting = calls.find(({ body }) => body.blocks?.some((block: any) => block.type === "actions"))!
  assert.deepEqual(waiting.body.blocks.find((block: any) => block.type === "actions"), {
    type: "actions", elements: [
      { type: "button", text: { type: "plain_text", text: "Approve" }, style: "primary", url: "https://approve.example/approvals/yes?via=slack" },
      { type: "button", text: { type: "plain_text", text: "Reject" }, style: "danger", url: "https://approve.example/approvals/no?via=slack" },
    ] })
  assert.deepEqual(run.at(-1)!.body.blocks, [title("✓ shop · deploy · ▰▰▰▰ 4/4"), context])
  // Everything else is a reply in its thread, and none of it shows in the channel.
  const replies = calls.filter(({ body }) => !body.blocks)
  assert.ok(replies.every(({ method, body }) => method === "chat.postMessage" && body.channel === "C0DEPLOYS" && body.thread_ts === "1765900000.000100" && !("reply_broadcast" in body)))
  const said = replies.flatMap(({ body }) => (body.text as string).split("\n"))
  assert.deepEqual([...said.slice(0, 2).sort(), ...said.slice(2)].map(line => line.replace(/\d+s$/, "0s")), ["✓ build · 0s", "✓ lint · 0s", "✓ Ship it? · approved by eric", "✓ deploy · 0s"])
})

test("a Slack reply says how long its step worked, without the wait for an answer; a cached one says so, and one that never ran says nothing", async () => {
  const texts: Array<string> = [], original = globalThis.fetch
  let limited = 1
  globalThis.fetch = async (_, init) => {
    const body = JSON.parse(String(init?.body ?? "{}"))
    // Slack takes about one a second: a refused reply is sent again.
    if (!body.blocks && limited-- > 0) return new Response(JSON.stringify({ ok: false, error: "ratelimited" }), { status: 429, headers: { "retry-after": "0" } })
    if (!body.blocks) texts.push(body.text)
    return Response.json({ ok: true, channel: "C1", ts: "1" })
  }
  const at = (seconds: number) => ({ workflowId: "ci", timestamp: new Date(1765900000000 + seconds * 1000).toISOString() })
  const step = (stepId: string, status: "running" | "complete" | "failed" | "reused" | "skipped", seconds: number) => ({ type: "step.status" as const, stepId, status, optional: false, ...at(seconds) })
  const asked = { stepId: "deploy", requestId: "1" }
  try {
    await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const notifiers = yield* makeNotifiers([Slack.layer({ channel: "#deploys" })], { resolve: () => Effect.succeed(Redacted.make("xoxb-test")) }, yield* Effect.scope)
      for (const event of [
        { type: "workflow.started" as const, ...at(0) },
        step("install", "running", 0), step("install", "complete", 31), step("lint", "reused", 31), step("tag", "skipped", 31),
        step("deploy", "running", 31),
        { type: "approval.requested" as const, ...asked, approval: { title: "Ship it?" }, ...at(33) },
        { type: "approval.resolved" as const, ...asked, title: "Ship it?", decision: "approved" as const, ...at(7233) },
        step("deploy", "complete", 7298), step("smoke <all>", "running", 7298), step("smoke <all>", "failed", 7302),
        { type: "workflow.completed" as const, conclusion: "failure" as const, ...at(7302) },
      ]) yield* notifiers.publish(event as RuntimeEvent)
    })))
  } finally { globalThis.fetch = original }
  assert.deepEqual(texts.flatMap(text => text.split("\n")), ["✓ install · 31s", "✓ lint · cached", "✓ Ship it? · approved", "✓ deploy · 1m 7s", "✗ smoke &lt;all&gt; · 4s"])
})

test("Slack asked too often takes the run's message again, and one update it never takes doesn't end the rest", async () => {
  const titles: Array<string> = [], original = globalThis.fetch
  const refusals: Record<string, { times: number; after: string }> = { "lint · ▰": { times: 2, after: "0" }, "build · ▰▰": { times: 1, after: "60" } }
  globalThis.fetch = async (_, init) => {
    const body = JSON.parse(String(init?.body ?? "{}"))
    const refused = Object.entries(refusals).find(([part, { times }]) => body.blocks && times > 0 && body.text.includes(part))?.[1]
    if (refused) {
      refused.times--
      return new Response(JSON.stringify({ ok: false, error: "ratelimited" }), { status: 429, headers: { "retry-after": refused.after } })
    }
    if (body.blocks) titles.push(body.text)
    return Response.json({ ok: true, channel: "C1", ts: "1" })
  }
  const at = { workflowId: "shop", timestamp: new Date(1765900000000).toISOString() }
  const step = (stepId: string, status: "running" | "complete") => ({ type: "step.status" as const, stepId, status, optional: false, ...at })
  try {
    await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const notifiers = yield* makeNotifiers([Slack.layer({ channel: "#deploys" })], { resolve: () => Effect.succeed(Redacted.make("xoxb-test")) }, yield* Effect.scope,
        {}, Effect.succeed([{ step: "lint" }, { step: "build" }, { step: "deploy" }]))
      for (const event of [
        { type: "workflow.started" as const, ...at }, step("lint", "running"), step("lint", "complete"), step("build", "running"), step("build", "complete"),
        step("deploy", "running"), step("deploy", "complete"), { type: "workflow.completed" as const, conclusion: "success" as const, ...at },
      ]) yield* notifiers.publish(event as RuntimeEvent)
    })))
  } finally { globalThis.fetch = original }
  assert.deepEqual(titles, ["► shop · Preparing · ▱▱▱ 0/3", "► shop · lint · ▱▱▱ 0/3", "► shop · lint · ▰▱▱ 1/3", "► shop · build · ▰▱▱ 1/3",
    "► shop · deploy · ▰▰▱ 2/3", "► shop · deploy · ▰▰▰ 3/3", "✓ shop · deploy · ▰▰▰ 3/3"])
})

test("while Slack keeps refusing, each event asks it once; when it takes one, a refusal is waited for again", async () => {
  const original = globalThis.fetch, tries: Array<number> = []
  let refuse = true, count = 0
  globalThis.fetch = async (_, init) => {
    if (JSON.parse(String(init?.body)).blocks) count++
    return refuse ? new Response(JSON.stringify({ ok: false, error: "ratelimited" }), { status: 429, headers: { "retry-after": "0" } }) : Response.json({ ok: true, channel: "C1", ts: "1" })
  }
  const at = { workflowId: "shop", timestamp: new Date(1765900000000).toISOString() }
  const step = (stepId: string) => ({ type: "step.status" as const, stepId, status: "running" as const, optional: false, ...at })
  try {
    await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const notifiers = yield* makeNotifiers([Slack.layer({ channel: "#deploys" })], { resolve: () => Effect.succeed(Redacted.make("xoxb-test")) }, yield* Effect.scope)
      const tell = function* (event: object, refused: boolean) {
        refuse = refused
        count = 0
        yield* notifiers.publish(event as RuntimeEvent)
        tries.push(count)
      }
      yield* tell({ type: "workflow.started", ...at }, true)
      yield* tell(step("a"), true); yield* tell(step("b"), true)
      yield* tell(step("c"), false)
      yield* tell({ ...step("a"), status: "complete" }, true); yield* tell({ ...step("b"), status: "complete" }, true)
      // Nothing comes after a question or the last one, so they are worth the wait.
      yield* tell({ type: "approval.requested", stepId: "c", requestId: "1", approval: { title: "Ship it?" }, ...at }, true)
      yield* tell({ type: "workflow.completed", conclusion: "success", ...at }, true)
    })))
  } finally { globalThis.fetch = original }
  assert.deepEqual(tries, [4, 1, 1, 1, 4, 1, 4, 4])
})

test("Slack counts two questions of a run, not what this event skips, and names what failed", async () => {
  const work = (id: string, command = "true") => CI.step(id, function* () {
    const source = yield* CI.Source
    yield* (yield* source.checkout()).exec(command)
  })
  const all: ReadonlyArray<StepAhead> = [{ step: "test" }, { question: "Ship it?" }, { step: "deploy" }, { step: "smoke" }, { question: "Announce it?" }, { step: "announce" }, { step: "tag", skipped: true }]
  const lists = async (smoke: string, known?: ReadonlyArray<StepAhead>, twice = false) => {
    const sent: Array<string> = [], original = globalThis.fetch
    globalThis.fetch = async (_, init) => {
      const { blocks, ts, text } = JSON.parse(String(init?.body ?? "{}"))
      if (blocks) sent.push(text)
      return Response.json({ ok: true, channel: "C1", ts: ts ?? "1" })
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
    return sent
  }
  const green = await lists("true", all)
  assert.deepEqual(green[0], "► ci · Preparing · ▱▱▱▱▱▱ 0/6")
  assert.ok(green.includes("► ci · smoke · ▰▰▰▱▱▱ 3/6"), JSON.stringify(green, null, 1))
  assert.deepEqual(green.at(-1), "✓ ci · announce · ▰▰▰▰▰▰ 6/6")
  // What a failure left out stays open in the bar.
  assert.deepEqual((await lists("false", all)).at(-1), "✗ ci · smoke · ▰▰▰▰▱▱ 4/6")
  // What isn't known counts when it comes.
  const part = await lists("true", [{ step: "test" }, { step: "deploy" }, { step: "announce" }], true)
  assert.equal(part[0], "► ci · Preparing · ▱▱▱ 0/3")
  assert.ok(part.includes("► ci · smoke · ▰▰▰▰▱▱ 4/6"), JSON.stringify(part, null, 1))
  // Without a list there is no total until the run ends.
  const none = await lists("true")
  assert.ok(none.slice(0, -1).every(title => !/[▰▱]/.test(title)) && none.includes("► ci · smoke · 3 steps done"), JSON.stringify(none, null, 1))
  assert.equal(none.at(-1), green.at(-1))
})

test("one Slack message holds a run of any size, and a thread that hangs holds up nothing", async () => {
  const sent: Array<{ readonly text: string; readonly blocks: ReadonlyArray<any> }> = [], original = globalThis.fetch
  let release = () => {}
  const replies: Array<string> = []
  const held = new Promise<void>(resolve => { release = resolve })
  globalThis.fetch = async (_, init) => {
    const body = JSON.parse(String(init?.body ?? "{}"))
    if (body.blocks) sent.push(body)
    else { replies.push(body.text); await held }
    return Response.json({ ok: true, channel: "C1", ts: "1" })
  }
  const steps = Array.from({ length: 100 }, (_, index) => `step ${index + 1} ${"&".repeat(200)}`), workflow = "ci", links = { approve: "https://a.example/yes", reject: "https://a.example/no" }
  const events = [
    RunEvent.Started({ workflow, steps: steps.map(step => ({ step })) }),
    ...steps.slice(0, 40).map((step, index) => RunEvent.StepFinished({ workflow, step, status: index < 20 ? "failed" : "passed" })),
    ...steps.slice(41, 61).map(step => RunEvent.ApprovalRequested({ workflow, step: "release", request: step, title: step, summary: "why ".repeat(2000), links })),
  ]
  try {
    await Effect.runPromise(Effect.gen(function* () {
      const notifier = yield* Notifier
      // Slack hangs on the first reply: all that follows still shows.
      for (const event of events) yield* notifier.notify(event)
      assert.equal(sent.length, 61)
      release()
      yield* notifier.notify(RunEvent.Finished({ workflow, conclusion: "failure" }))
    }).pipe(Effect.provide(Slack.layer({ channel: "#deploys" })), Effect.provideService(NotifierSecrets, { resolve: () => Effect.succeed(Redacted.make("xoxb-test")) })))
  } finally { globalThis.fetch = original }
  // Slack refuses more blocks, and longer texts in one.
  for (const { text, blocks } of sent) assert.ok(blocks.length <= 50 && text.length <= 3000 && blocks.every(block => (block.text?.text.length ?? 0) <= 3000))
  const shown = sent[40]!.blocks.map(block => block.text?.text ?? "").join("\n").replaceAll("&amp;", "").split("\n").filter(Boolean)
  assert.deepEqual(shown, ["*► ci · step 1  · ▰▰▰▰▰▰▱▱▱▱▱▱▱▱▱ 40/100*"])
  // Those that finished meanwhile share a few replies, each step once.
  assert.ok(replies.length < 30 && replies.every(text => text.length <= 3000), String(replies.length))
  assert.deepEqual(replies.flatMap(text => text.split("\n")).map(line => line.replaceAll("&amp;", "").trim()), steps.slice(0, 40).map((_, index) => `${index < 20 ? "✗" : "✓"} step ${index + 1}`))
  // Twenty questions of one step: ten with their buttons, and nothing in one message carries the same id twice.
  const last = sent[60]!.blocks
  assert.equal(last.filter(block => block.type === "actions").length, 10)
  assert.equal(last.at(-1).text.text, "10 more\n")
  assert.ok(last.every(block => !("block_id" in block)))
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
