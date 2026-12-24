# A workflow for any event

A push runs checks. A Workers alert pages, and a flag going live is announced
in your terminal. Every other event runs nothing.

[`.agents/ci.ts`](./.agents/ci.ts "source")

## Run it

```console
$ EFFECT_CI_EVENT=push effect-ci run
✓ test
$ EFFECT_CI_EVENT=flag_changed \
  EFFECT_CI_EVENT_PAYLOAD='{"flag":"new-checkout","enabled":true,"delivery":"d1"}' effect-ci run
🚩 new-checkout is live
✓ announce new-checkout
$ EFFECT_CI_EVENT=slack_reaction EFFECT_CI_EVENT_PAYLOAD='{"reaction":"eyes","message":{"channel":"C1","ts":"1"}}' effect-ci run
Nothing ran: no workflow handles slack_reaction.
```

## Send it to a host

Sign the body with the host's `EFFECT_CI_EVENTS_SECRET`:

```sh
body='{"type":"flag_changed","flag":"new-checkout","enabled":true}'
t=$(date +%s)
sig=$(printf '%s.%s' "$t" "$body" | openssl dgst -sha256 -hmac "$EFFECT_CI_EVENTS_SECRET" -hex | sed 's/.* //')
curl -X POST "$HOST/events/<repo>" -H "x-effect-ci-signature: t=$t,v1=$sig" -H "x-effect-ci-delivery: $(uuidgen)" -d "$body"
```

```console
{"status":"started","instanceId":"event-<repo>-…","tag":"FlagChanged","url":"…/runs/event-<repo>-…"}
```

## Workers alerts from Cloudflare

Add a Notifications **generic webhook** destination:

- URL: `$HOST/events/<repo>/cloudflare`
- Secret: the host's `EFFECT_CI_EVENTS_SECRET`

Then send a Workers alert policy to that destination. Each alert becomes a
`WorkersAlert` with `worker` (the policy's name when the alert doesn't name one
Worker), `alert` (the alert type), `url` and `text`. One alert is one run, so a
resent alert doesn't run twice.

## Your own events

Any other signed POST with `"type": "webhook"` is a `Webhook`. Decode its body with Schema:

[`.agents/ci.ts`](./.agents/ci.ts#symbol=Rollback "source")

The host reads the handler keys from the landed default branch's `.agents/ci.ts`
without starting a Container. An event with no handler answers
`{"status":"ignored"}`.

- The run has no ref. It gets no deploy token, and it writes no receipts.
- Each step's replay key includes the event, so each delivery runs once. A retried delivery is the same run.
