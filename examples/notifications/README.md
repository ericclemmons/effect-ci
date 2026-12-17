# Post each run to Slack and Discord

Lint and build, ask before deploying, and keep one Slack and one Discord
message up to date while it runs.

[`.agents/ci.ts`](./.agents/ci.ts "source")

Set the tokens in your shell, then run:

```sh
export SLACK_BOT_TOKEN=xoxb-…
export DISCORD_WEBHOOK_URL=https://discord.com/api/webhooks/…
```

```sh
ci run
```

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

Slack gets the same text through `chat.postMessage`, then `chat.update`.

## Write your own notifier

[`.agents/ntfy.ts`](./.agents/ntfy.ts "source")

```sh
NTFY_TOPIC=my-deploys ci --workflow .agents/ntfy.ts run
```

[CI.Notifier](../../packages/ci/NOTIFIER.md)
