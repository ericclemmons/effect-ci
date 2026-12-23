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

It posts from `ci run`, in your shell or in GitHub Actions. A push to your own host doesn't
post yet.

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

Slack gets one message as well: progress, repository@commit and Dashboard, then only
what runs, failed or waits. It updates in place (`chat.postMessage`, then `chat.update`):

```text
∗ notifications · Ship it? · Awaiting review · ▰▰▱▱ 2/4
acme/shop@0123456 • Dashboard

Ship it?
Lint and build passed.
[Approve] [Reject]
```

An update makes no sound, so each question also gets one short message, with a link to
the run's. It says who answered once someone does:

```text
⏳ Ship it? waits for your answer: notifications
```

## Write your own notifier

[`.agents/ntfy.ts`](./.agents/ntfy.ts "source")

```sh
NTFY_TOPIC=<your-topic> ci --workflow .agents/ntfy.ts run
```

[CI.Notifier](../../packages/ci/NOTIFIER.md)
