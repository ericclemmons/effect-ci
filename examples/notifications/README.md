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

On your host, set them once instead:

```sh
ci secrets set SLACK_BOT_TOKEN --host slack.com
ci secrets set DISCORD_TOKEN --host discord.com
```

Then run it on `main`:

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

Slack gets the run card the hosted GitHub app posts: a summary with progress,
repository@commit and Dashboard, and one thread reply with the step list. Both
update in place (`chat.postMessage`, then `chat.update`):

```text
∗ notifications · Ship it? · Awaiting review · 2 steps done
acme/shop@0123456 • Dashboard
└ thread
  1. ✅ lint
  2. ✅ build
  3. ⏳ *Ship it?* — waiting
  4. ○ deploy
```

The thread lists every step from the start, with the current one in bold. While an
approval waits, it also shows the question with Approve and Reject buttons.

## Write your own notifier

[`.agents/ntfy.ts`](./.agents/ntfy.ts "source")

```sh
NTFY_TOPIC=<your-topic> ci --workflow .agents/ntfy.ts run
```

[CI.Notifier](../../packages/ci/NOTIFIER.md)
