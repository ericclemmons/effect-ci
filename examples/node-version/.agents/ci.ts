import * as CI from "@effect-ci/ci"
import * as LocalContainer from "@effect-ci/local-container"

import { verifyNode } from "./ci/actions.ts"

const workflow = CI.workflow("node-version", function* ({ event }) {
  const { type, ref } = event
  const local = type === "workflow_dispatch" && !ref
  if (type === "pull_request" || (type === "push" && ref === "refs/heads/main") || local) {
    return yield* verifyNode()
  }
})

export const local = ({ root }: { readonly root: string }) => LocalContainer.makeRunner({
  image: "ghcr.io/jdx/mise:2026.9.11-debian",
  root,
})

export default workflow
