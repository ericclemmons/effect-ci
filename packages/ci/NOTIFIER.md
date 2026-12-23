# CI.Notifier

Post each run to Slack, Discord, or anywhere else. Give a workflow notifiers
with `CI.provide`:

[`.agents/ci.ts`](../../examples/notifications/.agents/ci.ts#symbol=default "source")

Notifiers post from `ci run`: in your shell or in GitHub Actions. A push to your own
host doesn't post yet.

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

Slack gets one message too: progress and where the run came from. The question and its
buttons are in it only while it waits:

```text
∗ shop · Ship it? · Awaiting review · ▰▰▱▱ 2/4
acme/shop@0123456 • Dashboard

Ship it?
Lint and build passed.
[Approve] [Reject]
```

Its thread gets a reply as each step finishes, with its time:

```text
✓ lint · 4s
✓ build · 9s
✓ Ship it? · approved by eric
✓ deploy · 12s
```

Slack notifies nobody of a change to a message, so nothing rings when a question comes up.

`ci run` reads the number of steps from the text of `ci.ts`, so a message never runs a
step's code. A step the text doesn't settle, such as one in a loop, counts when it starts.

## provide

`CI.provide(...layers)` adds notifiers to a workflow. Each one gets every event
of the run.

| Layer | Posts to | Secret |
| --- | --- | --- |
| `Slack.layer({ channel })` from `effect-ci/slack` | One Slack message, updated in place: progress, repository@commit and Dashboard, and a waiting question with its buttons. Each finished step is a reply in its thread, with its time | `SLACK_BOT_TOKEN`, a bot with `chat:write` that is in the channel |
| `Discord.layer({ webhook })` from `effect-ci/discord` | One Discord message, updated in place | `DISCORD_TOKEN`, the last part of the channel's webhook; `webhook` is the address before it, `https://discord.com/api/webhooks/123` |
| `Ntfy.layer({ topic, server? })` from `effect-ci/ntfy` | A phone push when the run waits for approval, and when it ends | `NTFY_TOKEN`, only for a topic that needs one |
| `GoogleChat.layer({ webhook })` from `effect-ci/google-chat` | One thread per run: an approval card, each answer, the result | `GOOGLE_CHAT_TOKEN`, the `token` in the space's incoming webhook; `webhook` is that address without `&token=…` |
| `CI.notifier(id, fn)` | Whatever `fn` does | Any |

The repository names only the channel or the address. Tokens stay with whoever runs CI, as
variables of `ci run`. Without one, the run still passes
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
| `Started` | The run starts | `workflow`, and when the run has them `repository`, `revision`, `url` (its page, such as the GitHub Actions run), `steps` (what it will do and ask, in order), as far as the text says |
| `StepStarted` | A step starts to work | `workflow`, `step` |
| `StepFinished` | A step passes, fails, replays from cache, or is skipped | `workflow`, `step`, `status`, and `durationMs` for one that ran, without the time it waited for an answer |
| `ApprovalRequested` | A step waits for approval | `workflow`, `step`, `request` (names the question), `title`, `summary`, `links` |
| `ApprovalResolved` | Someone answers | `workflow`, `step`, `request`, `title`, `decision`, `actor` |
| `Finished` | The run ends | `workflow`, `conclusion` |

`links` is `{ approve, reject }`: signed one-tap answer links, when the run
serves them. A GET shows the question; a POST answers it. ntfy, Google Chat and
Slack render them as buttons.

For an Effect-based notifier, build a layer of `CI.Notifier` yourself:
`Layer.succeed(CI.Notifier, { id, notify: (event) => … })`.

[Example](../../examples/notifications) · [Notifier source](./src/notify.ts)
