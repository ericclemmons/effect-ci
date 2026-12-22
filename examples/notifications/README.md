# Post each run to Slack and Discord

Lint and build, ask before deploying, and keep one Slack and one Discord
message up to date while it runs.

[`.agents/ci.ts`](./.agents/ci.ts "source")

Set the tokens in your shell, then run on `main`:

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

Slack gets the run card the hosted GitHub app posts: a summary with progress,
repository@commit and Dashboard, and one thread reply with the step list. Both
update in place (`chat.postMessage`, then `chat.update`):

```text
✓ notifications · deploy · 4 steps done
acme/shop@0123456 • Dashboard
└ thread
  1. ✅ lint
  2. ✅ build
  3. ✅ Ship it? by eric — approved
  4. ✅ deploy
```

While an approval waits, the summary reads `∗ notifications · Ship it? · Awaiting
review · 2 steps done`. Answer it in your terminal, or in Cloudflare's dashboard
from the link a push prints ([Approvals](../../packages/cli/README.md#approvals)).

## Write your own notifier

[`.agents/ntfy.ts`](./.agents/ntfy.ts "source")

```sh
NTFY_TOPIC=<your-topic> ci --workflow .agents/ntfy.ts run
```

[CI.Notifier](../../packages/ci/NOTIFIER.md)
