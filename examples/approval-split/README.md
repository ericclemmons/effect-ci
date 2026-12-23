# Ask for approval in the middle of a step

Put the preview up, ask, then deploy. An approval splits the step it is in:
the work before it, the question, then the rest. An approval in the workflow
body gates every step the workflow yields after it.

[`.agents/ci.ts`](./.agents/ci.ts "source")

```console
$ ci plan
▸ Push to main
○ build
  $ echo built
○ deploy before Ship it? depends on build
  $ echo cf preview
⏸ Ship it? depends on deploy before Ship it?
○ deploy if approved
  $ echo cf deploy
⏸ Announce it? after deploy
○ announce depends on build if approved
  $ echo announced

▸ Push to another branch
○ build
  $ echo built

▸ Merge queue
  same as Push to another branch
```

```mermaid
flowchart LR
  step_build["build"]
  step_deploy_before_1["deploy before Ship it?"]
  approval_deploy{"Ship it?"}
  step_deploy["deploy"]
  approval_effect_ci_approval_split_fixture{"Announce it?"}
  step_announce["announce"]
  step_build --> step_deploy_before_1
  step_deploy_before_1 --> approval_deploy
  approval_deploy -- approved --> step_deploy
  step_deploy -.-> approval_effect_ci_approval_split_fixture
  step_build --> step_announce
  approval_effect_ci_approval_split_fixture -- approved --> step_announce
```

[CI.Approval](../../packages/ci/APPROVAL.md)
