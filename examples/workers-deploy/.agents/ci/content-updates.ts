import * as CI from "effect-ci"
import * as Effect from "effect/Effect"

export const contentVersion = CI.step("check for updates", function* () {
  const response = yield* Effect.tryPromise(() =>
    fetch("https://example.com/", { method: "HEAD" }),
  )

  return response.ok ? response.headers.get("last-modified") : null
}).pipe(CI.always)

export const build = CI.step("build", function* () {
  yield* contentVersion
  const workspace = yield* CI.workspace

  return yield* workspace.exec("npm run build")
})

const deploy = CI.step("deploy", function* () {
  const workspace = yield* build
  yield* CI.env("CLOUDFLARE_API_TOKEN")

  yield* workspace.exec("npm run deploy")
})

export const schedule = "0 3 * * *"

export default CI.on({
  Push: ({ branch }) => (branch === "main" ? deploy : build),
  MergeQueue: build,
  Schedule: deploy,
})
