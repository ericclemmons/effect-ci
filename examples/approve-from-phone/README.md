# Approve from your phone, Slack or Google Chat

Ask before deploying, and answer with one tap on your phone, or one click in
Slack or Google Chat.

[`.agents/ci.ts`](./.agents/ci.ts "source")

Each approval gets a signed Approve and Reject link. Each link works once, for
this run and this exact question, and expires after 24 hours.

## ntfy

[ntfy](https://ntfy.sh) pushes to the ntfy app on your phone. Approve and Reject
POST the link straight from the notification, so one tap answers without opening
a page.

Your phone must reach the run. Tunnel the run's link port, then run with the
tunnel's URL:

```sh
cloudflared tunnel --url http://127.0.0.1:8790
```

```sh
EFFECT_CI_APPROVAL_URL=https://<name>.trycloudflare.com ci run
```

```console
built
cf preview

⏸ Approval requested: Ship it?
  The preview is up.
Ship it? [approve=y / reject=n or Enter]
  Approved from ntfy.

cf deploy

✓ build
✓ deploy before Ship it? depends on build
✓ Ship it? depends on deploy before Ship it?
✓ deploy if approved
```

| The push | After the tap |
| --- | --- |
| ![ntfy shows Ship it? with Approve and Reject buttons](./screenshots/ntfy-push.png) | ![Approve shows a check, and the run's ✓ passed push arrives](./screenshots/ntfy-approved.png) |

On ntfy.sh, anyone who knows the topic can read it and tap Approve. Use a topic
as hard to guess as a password, or your own server (below) with access control.
A topic that needs a token reads it from `NTFY_TOKEN`.

## Google Chat

Add an incoming webhook to the space (space name → Apps & integrations → Add
webhooks), then:

```sh
export GOOGLE_CHAT_WEBHOOK_URL='https://chat.googleapis.com/v1/spaces/…/messages?key=…&token=…'
```

Each run gets one thread: a card when it waits for approval, then each answer
and the result. Webhook cards can only open links; button callbacks need a full
Chat app. So Approve and Reject open the run's confirm page, and one tap there
answers.

```json
{
  "text": "⏸ approve-from-phone: Ship it?",
  "cardsV2": [{
    "cardId": "approval",
    "card": {
      "header": { "title": "Ship it?", "subtitle": "approve-from-phone · deploy" },
      "sections": [{
        "widgets": [
          { "textParagraph": { "text": "The preview is up." } },
          { "buttonList": { "buttons": [
            { "text": "Approve", "type": "FILLED", "onClick": { "openLink": { "url": "https://<name>.trycloudflare.com/approvals/eyJydW4i…?via=google-chat" } } },
            { "text": "Reject", "type": "OUTLINED", "onClick": { "openLink": { "url": "https://<name>.trycloudflare.com/approvals/eyJydW4i…?via=google-chat" } } }
          ] } }
        ]
      }]
    }
  }],
  "thread": { "threadKey": "effect-ci-ef157e4f-72e6-4cfc-83ff-625058674a3d" }
}
```

## Slack

`Slack.layer` adds the same two buttons under the run's message while the
approval waits. They open the confirm page:

```json
{
  "type": "actions",
  "block_id": "approval:deploy",
  "elements": [
    { "type": "button", "text": { "type": "plain_text", "text": "Approve: Ship it?" }, "style": "primary", "url": "https://<name>.trycloudflare.com/approvals/eyJydW4i…?via=slack" },
    { "type": "button", "text": { "type": "plain_text", "text": "Reject" }, "style": "danger", "url": "https://<name>.trycloudflare.com/approvals/eyJydW4i…?via=slack" }
  ]
}
```

## The confirm page

Opening a link only shows the question, so link previews and unfurlers never
answer. The button POSTs the answer:

| Open the link | Tap Approve | Open it again |
| --- | --- | --- |
| ![Ship it? with the run, the summary and an Approve button](./screenshots/confirm-page.png) | `Approved: Ship it?` `The run continues. You can close this page.` | ![Already answered](./screenshots/already-answered.png) |

A link the run no longer accepts says why, with `410 Already answered` (tapped
twice, or the other button), `410 This approval link expired`, or `404 This
approval link is not valid` (an edited token, or a link from another run). Once
the run ends, its links stop answering at all.

When nobody answers before the links expire, the run stops:

```console
Error [CI_APPROVAL_UNAVAILABLE]: deploy was not answered: its approval links expired
```

## Where links work

`ci run` serves the links while a run with notifiers waits for approval, on
`127.0.0.1:8790` when `EFFECT_CI_APPROVAL_URL` is set (`EFFECT_CI_APPROVAL_PORT`
picks another port). In a terminal without it, the links use a random local
port: a Slack or Google Chat click on the same computer works, a phone does not.
The terminal prompt still works, and the first answer wins. Without a terminal
or `EFFECT_CI_APPROVAL_URL`, a run fails at the approval with how to answer it,
as before.

The answer names where it came from (`approved from ntfy`). That name comes from
the link and is not verified.

## On your Cloudflare host

A run on your host (`ci push`, `git push`) sends the links itself, wherever
`ci setup` was told to send them:

```sh
ci setup --ntfy-topic "deploys-$(openssl rand -hex 6)"
```

| `ci setup` flag | Sends |
| --- | --- |
| `--ntfy-topic` (`--ntfy-server`, `--ntfy-token` optional) | The ntfy push with one-tap Approve and Reject |
| `--google-chat-webhook` | The Google Chat card |

Setup stores each as a host secret and prints the topic to subscribe to. A later
`ci setup` without the flag keeps it; an empty value turns it off.

The host keeps each pending approval in its `ApprovalStore` Durable Object, so a
link answers once even when two people tap at the same moment. Its links last
as long as the run waits: 7 days. Cloudflare Access skips `/approvals/*`, because
a phone's tap has no Access session; the signed link is the permission.
`EFFECT_CI_APPROVAL_LINK_KEY` (the signing key) and `EFFECT_CI_PUBLIC_URL` are
set by `ci setup`.

## Run your own ntfy server

```sh
docker run -d --name ntfy -p 80:80 -v /var/cache/ntfy:/var/cache/ntfy \
  binwiederhier/ntfy serve --cache-file /var/cache/ntfy/cache.db
```

```ts
Ntfy.layer({ topic: "deploys", server: "https://ntfy.example.com" })
```

Point the ntfy app at your server, and see [ntfy's access control](https://docs.ntfy.sh/config/#access-control)
to require a token.

[CI.Notifier](../../packages/ci/NOTIFIER.md) · [CI.Approval](../../packages/ci/APPROVAL.md)
