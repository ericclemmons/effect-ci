# CI.Notifier

Post each run to Slack, Discord, or anywhere else. Give a workflow notifiers
with `CI.provide`:

[`.agents/ci.ts`](../../examples/notifications/.agents/ci.ts#symbol=default "source")

Each notifier keeps its messages for the run and updates them as steps finish.
Discord gets one message:

```text
notifications: ✓ passed
✓ lint
✓ build
✓ Ship it? approved by eric
✓ deploy
```

`ci run deploy` notifies wherever the default workflow does. `ci plan` never
notifies.

Slack gets a summary and its thread. The thread lists every step from the start,
also those still to come, with the current one in bold. `ci run` reads them from the
text of `ci.ts`, so a message never runs a step's code. A step the text doesn't settle,
such as one in a loop, joins the list when it starts:

```text
∗ notifications · Ship it? · Awaiting review · ▰▰▱▱ 2/4
acme/shop@0123456 • Dashboard
└ thread
  1. ✅ lint
  2. ✅ build
  3. ⏳ *Ship it?* — waiting
  4. ○ deploy
```

## provide

`CI.provide(...layers)` adds notifiers to a workflow. Each one gets every event
of the run.

| Layer | Posts to | Host secret |
| --- | --- | --- |
| `Slack.layer({ channel })` from `effect-ci/slack` | The run card: a summary with progress, repository@commit and Dashboard; a thread reply with the steps and approval buttons. Both update in place | `SLACK_BOT_TOKEN`, a bot with `chat:write` that is in the channel |
| `Discord.layer` from `effect-ci/discord` | One Discord message, updated in place | `DISCORD_WEBHOOK_URL`, the channel's webhook |
| `Ntfy.layer({ topic, server? })` from `effect-ci/ntfy` | A phone push when the run waits for approval, and when it ends | `NTFY_TOKEN`, only for a topic that needs one |
| `GoogleChat.layer` from `effect-ci/google-chat` | One thread per run: an approval card, each answer, the result | `GOOGLE_CHAT_WEBHOOK_URL`, the space's incoming webhook |
| `CI.notifier(id, fn)` | Whatever `fn` does | Any |

The repository names only the channel. Tokens stay with whoever runs CI: your
shell locally, the host's secrets remotely. Without one, the run still passes
and says why it didn't post:

```console
$ ci run
⚠ slack: SLACK_BOT_TOKEN is not set, so this run does not post to Slack
…
✓ deploy  <…>s
```

A notifier never fails a run. One that throws, or takes longer than 20 seconds,
prints one warning and gets no more events that run:

```console
⚠ slack: notification failed, so it gets no more events this run
```

## notifier

`CI.notifier(id, fn)` makes a notifier from a function. Each event waits for the
one before it. `CI.RunEvent.$match` handles every kind of event, and TypeScript
fails when one is missing:

[`.agents/ntfy.ts`](../../examples/notifications/.agents/ntfy.ts "source")

| Event | When | Fields |
| --- | --- | --- |
| `Started` | The run starts | `workflow`, and when the run has them `repository`, `revision`, `url` (its page, such as the GitHub Actions run), `steps` (what it will do and ask, in order), `moreSteps` (there may be more) |
| `StepStarted` | A step starts to work | `workflow`, `step` |
| `StepFinished` | A step passes, fails, replays from cache, or is skipped | `workflow`, `step`, `status` |
| `ApprovalRequested` | A step waits for approval | `workflow`, `step`, `request` (names the question), `title`, `summary`, `links` |
| `ApprovalResolved` | Someone answers | `workflow`, `step`, `request`, `title`, `decision`, `actor` |
| `Finished` | The run ends | `workflow`, `conclusion` |

`links` is `{ approve, reject }`: signed one-tap answer links, when the run
serves them. A GET shows the question; a POST answers it. ntfy, Google Chat and
Slack render them as buttons.

For an Effect-based notifier, build a layer of `CI.Notifier` yourself:
`Layer.succeed(CI.Notifier, { id, notify: (event) => … })`.

[Example](../../examples/notifications) · [Notifier source](./src/notify.ts)
