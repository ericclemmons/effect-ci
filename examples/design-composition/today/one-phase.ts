import * as CI from "@effect-ci/ci"

// Today's runtime, written in the proposed one-phase shape.
export const workspace = CI.step("install", function* () {
  const source = yield* CI.Source
  const checkout = yield* source.checkout()

  return yield* checkout.exec("pnpm install")
})

export const lint = CI.step("lint", function* () {
  const ready = yield* workspace

  yield* ready.exec("pnpm lint")
})

export const build = CI.step("build", function* () {
  const ready = yield* workspace

  return yield* ready.exec("pnpm build")
})

export const deploy = CI.step("deploy", function* () {
  const [, output] = yield* CI.all([lint, build])
  const approval = yield* CI.Approval

  yield* approval.request({ title: "Ship it?", summary: "Lint and build passed." })
  yield* CI.env("CLOUDFLARE_API_TOKEN")
  return yield* output.exec("cf deploy")
})

export default CI.workflow("walkthrough", function* () {
  yield* deploy
})
