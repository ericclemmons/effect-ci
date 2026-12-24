# Post each run to Slack and Discord

Lint and build, ask before deploying, and keep one Slack and one Discord
message up to date while it runs.

[`.agents/ci.ts`](./.agents/ci.ts "source")

Your Discord webhook's address ends in its token. Write the address without it in
`.agents/ci.ts`. Set the tokens in your shell:

```sh
export SLACK_BOT_TOKEN=xoxb-…
export DISCORD_TOKEN=…
```

Then run it on `main`:

```sh
ci run
```

It posts from `ci run`, in your shell or in GitHub Actions. A push to your own host posts only
the question to Slack ([Set up Slack](../../apps/effect-ci/SELF-HOST.md#set-up-slack)).

Discord gets one message, then edits it after each event:

```console
POST /api/webhooks/…?wait=true
notifications: running

PATCH /api/webhooks/…/messages/1300000000000000001
notifications: running
✓ lint
✓ build
⏸ Ship it?

PATCH /api/webhooks/…/messages/1300000000000000001
notifications: ✓ passed
✓ lint
✓ build
✓ Ship it? approved
✓ deploy
```

Slack gets one message as well: progress, repository@commit and Dashboard. It updates in
place (`chat.postMessage`, then `chat.update`). The question and its buttons are in it only
while it waits:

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

Slack may not notify anyone when a question comes up.

## Write your own notifier

This one only prints to your terminal:

[`.agents/terminal.ts`](./.agents/terminal.ts "source")

```sh
ci --workflow .agents/terminal.ts run
```

[CI.Notifier](../../packages/ci/NOTIFIER.md)
