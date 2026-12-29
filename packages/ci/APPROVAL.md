# CI.Approval

Use `yield* CI.Approval` to get the host's approval service. An action can pause
before a release without choosing Slack, GitHub, or an approval UI itself.

## request

`approval.request({ title, summary, approveLabel?, rejectLabel? })` waits for the
host's decision. Approval returns the decision and optional actor. Rejection or
an unavailable handler fails with `ApprovalError`, so later work does not run.
Planning records the request without asking a reviewer.

[Request before deployment](../../examples/hitl-deploy/.agents/ci/actions.ts#symbol=deploy "source")

The host owns request delivery, reviewer identity, and response handling. An
approval does not independently authorize credentials or deployment targets.

[GitHub](../../examples/hitl-deploy) · [Slack](../../examples/notifications)

## approval

`yield* CI.approval({ title, summary })` asks right there, with no service to
bind. Each approval splits the step it is in: the work before it, the question,
then the rest. Whatever depends on the step waits for the rest. In a workflow
body, the approval gates every step the workflow yields after it. Every plan
format draws the split:

[Approve between the preview and the deploy](../../examples/approval-split/.agents/ci.ts#symbol=deploy "source")

```console
$ ci plan
▸ Push to main
…
○ deploy before Ship it? depends on build
  $ echo cf preview
⏸ Ship it? depends on deploy before Ship it?
○ deploy if approved
  $ echo cf deploy
```

A workflow may only decide by what a step returns, `if (yield* detect) yield* approve`: on a host, deciding by a
variable that a step sets can skip the approval.

Waiting for the answer is no failure: `Effect.catch` or `Effect.retry` around an approval never sees it. On a host a no
ends the run; in a local run it is an `ApprovalError` that you can catch.
A check beside the approval, as in `CI.all([test, release])`, doesn't hold it back when it fails: put `test` before
`release` if it must pass first.

On a host, the steps that passed before the question don't run again after the yes: a deploy goes out once.
After a no, their `CI.rollback` steps run; one made inside the workflow's own function can't, and the run says so.
Once a newer commit has landed on main they don't run: they would undo its deploy.
Cleanup such as `Effect.ensuring` runs when the run stops to wait, so don't tear down there a preview you need after
the yes.
Updating the host closes its open questions: no answer counts any more, and **Run again** on the run's page asks again.
What the steps before the question did stays as it is, and their `CI.rollback` steps don't run. To undo it, run again and
reject. Those steps run once more first, so a rollback to "the version before" would find this same deploy: name the
version it should go back to.

A step that asks for approval never replays whole from a cache, because that
would skip the question. The work before and after the question replays on its
own terms.

## Replay an earlier approval

A yes counts again only when nothing new would ship, in a local run and on a host's main branch:

| Since the yes | |
|---|---|
| nothing, or an empty commit | not asked |
| a file that no step after the question reads | not asked |
| a file that one of them reads | asked again |
| any file, when a step after the question failed or can't be traced | asked again |
| on a host: a secret, or the account, of the asking step or one after it | asked again |

On a host, a step that asked and then failed itself always asks again.

```console
$ ci run
✓ Ship it? ⚡ previously approved
…
✓ Ship it? ⚡ previously approved depends on build
✓ deploy if approved
```

The approval keeps its own record; the rest of the step shows its own status.

Work that ran before the question (other than the install), a changed title, summary or label, and `--force`
ask again too. A refusal is never remembered: an unchanged retry asks again under
the same request id. Asking the same question twice in one step gives each its
own id: `<workflow>:<step>:1`, then `:2`, or the request's `id`. A workflow-body
approval is `<workflow>:1`, `<workflow>:2`, …

[Replay hook](./src/internal.ts#symbol=ApprovalReplay "source")

## command

When another system already asks for proof of presence, make its approval the
answer instead of asking twice. `command` is argv, run without a shell, so a
value from a registry stays one argument. Approving runs it as the approver, in
their terminal, without the step's `CI.env` secrets. Its own prompts (npm's 2FA)
appear there, and a nonzero exit rejects.

[Approve a staged npm package](../../examples/npm-publish/.agents/ci.ts#symbol=approve "source {12}")

Only a host that sets `runsCommands` runs it: the local CLI does. Every other
host, including hosted runs and `effect-ci push`, fails the request with the
command to run, instead of approving without it. Without a terminal (agents,
CI), `EFFECT_CI_APPROVAL_<TITLE>=true` runs it.

A request with a command gets no one-tap links: a link can't answer npm's 2FA in
your terminal. A replayed approval (`⚡ previously approved`) never runs the
command again.

## Host wiring

A host that approves through environment variables reads one per approval. Its
id is its title in capitals, `Ship it?` is `SHIP_IT`, so
`EFFECT_CI_APPROVAL_SHIP_IT=approved` answers it wherever it is asked. The step's
`EFFECT_CI_APPROVAL_DEPLOY=approved` still answers every approval in `deploy`; a
title without letters or digits uses the step's name.
Without one, a local `effect-ci run` in a terminal asks there
([CLI approvals](../cli/README.md#approvals)). A `ci run` with notifiers also gets
signed one-tap links, so Slack or Google Chat can answer
([CI.Notifier](./NOTIFIER.md)).

A host that mints links implements `links` on its `ApprovalHandler`: it returns
`{ approve, reject }` for a request before the run announces it. Each link is
bound to the run, the request id and the request's `key` (its hash), and
expires; the host answers each request once.
