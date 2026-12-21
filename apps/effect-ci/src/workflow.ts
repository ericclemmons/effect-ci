import * as CI from "@effect-ci/ci"

import { build } from "./actions.ts"

const release = CI.step("release", function* () {
  const workspace = yield* build
  const approval = yield* CI.Approval

  yield* approval.request({
    title: "Approve the test release?",
    summary: "Cloudflare build passed. Approval runs an echo command only; no production resources will change.",
  })

  return yield* workspace.exec("echo npx cf deploy --prebuilt --mode production")
})

function* hosted({ raw }: CI.Event) {
  const target = (raw.payload as { readonly target?: unknown } | undefined)?.target

  if (target === "release") {
    return yield* release
  }

  if (target !== undefined && target !== "build") {
    throw new Error("Unknown hosted target; choose build or release")
  }

  return yield* build
}

export default CI.on({
  Push: hosted,
  MergeQueue: () => build,
  Dispatch: hosted,
})
