// @effect-diagnostics unstableApiUsage:off
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"
import { Activity, DurableDeferred, Workflow } from "effect/workflow"
import * as CI from "effect-ci"
import * as Slack from "effect-ci/slack"

const Walkthrough = Workflow.make("walkthrough", {
  payload: { sha: Schema.String },
  error: CI.CommandFailed,
  idempotencyKey: ({ sha }) => sha,
})

const lint = Activity.make({
  name: "lint",
  error: CI.CommandFailed,
  execute: Effect.gen(function* () {
    const workspace = yield* CI.ReadyWorkspace

    yield* workspace.exec("pnpm lint")
  }),
})

const build = Activity.make({
  name: "build",
  success: CI.DurableWorkspace,
  error: CI.CommandFailed,
  execute: Effect.gen(function* () {
    const workspace = yield* CI.ReadyWorkspace

    return yield* workspace.exec("pnpm build")
  }),
})

const rollback = Activity.make({
  name: "rollback",
  error: CI.CommandFailed,
  execute: Effect.gen(function* () {
    const workspace = yield* CI.ReadyWorkspace

    yield* workspace.exec('echo "triggered the rollback"')
  }),
})

const smoke = Activity.make({
  name: "smoke",
  error: CI.CommandFailed,
  execute: Effect.gen(function* () {
    const workspace = yield* CI.ReadyWorkspace

    // Fails on purpose after a second, so the deploy rolls back.
    yield* workspace.exec("sleep 1 && exit 1")
  }),
})

const shipIt = DurableDeferred.make("Ship it?", {
  success: Schema.Literals(["approved", "rejected"]),
})

const WalkthroughLive = Walkthrough.toLayer(Effect.fnUntraced(function* () {
  const approval = yield* CI.DurableApproval
  const [, output] = yield* Effect.all([lint, build], { concurrency: "unbounded" })
  const token = yield* DurableDeferred.token(shipIt)

  yield* approval.request({ title: "Ship it?", summary: "Lint and build passed.", token })
  const decision = yield* DurableDeferred.await(shipIt)

  if (decision === "approved") {
    const deploy = Activity.make({
      name: "deploy",
      success: CI.DurableWorkspace,
      error: CI.CommandFailed,
      execute: Effect.gen(function* () {
        // Commands after this line see process.env.CLOUDFLARE_API_TOKEN.
        yield* CI.env("CLOUDFLARE_API_TOKEN").pipe(Effect.orDie)

        return yield* output.exec("cf deploy")
      }),
    })

    yield* deploy.pipe(Walkthrough.withCompensation(() => Effect.orDie(rollback)))
    yield* smoke
  }
}))

export default CI.fromWorkflow(
  WalkthroughLive.pipe(
    Layer.provide(CI.ReadyWorkspace.layer),
    Layer.provide(Slack.layer({ channel: "#deploys" })),
  ),
)
