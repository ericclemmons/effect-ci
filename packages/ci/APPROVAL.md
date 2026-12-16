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

[GitHub](../../examples/hitl-deploy) · [Slack](../../examples/cloudflare-hitl-release)

## command

When another system already asks for proof of presence, make its approval the
answer instead of asking twice. With `command`, approving runs that command as
the approver, in their terminal, without the step's `CI.env` secrets. Its own
prompts (npm's 2FA) appear there, and a nonzero exit rejects.

[Approve a staged npm package](../../examples/npm-publish/.agents/ci.ts#symbol=approve "source {11}")

Without a terminal (agents, CI) the request fails with the command to run.
`EFFECT_CI_APPROVAL_<STEP>=true` runs it without a terminal. Hosted runs don't
run approval commands yet: the run stops and prints the command.

## Host wiring

A host that approves through environment variables reads one per action:
`EFFECT_CI_APPROVAL_DEPLOY=approved` answers only the `deploy` action's request.
Without one, a local `effect-ci run` in a terminal asks there
([CLI approvals](../cli/README.md#approvals)).
