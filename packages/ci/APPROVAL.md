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
answer instead of asking twice. `command` is argv, run without a shell, so a
value from a registry stays one argument. Approving runs it as the approver, in
their terminal, without the step's `CI.env` secrets. Its own prompts (npm's 2FA)
appear there, and a nonzero exit rejects.

[Approve a staged npm package](../../examples/npm-publish/.agents/ci.ts#symbol=approve "source {11}")

Only a host that sets `runsCommands` runs it: the local CLI does. Every other
host, including hosted runs and `effect-ci push`, fails the request with the
command to run, instead of approving without it. Without a terminal (agents,
CI), `EFFECT_CI_APPROVAL_<STEP>=true` runs it.
