import * as CI from "@effect-ci/ci"
import { checks } from "./ci/actions.ts"

export default CI.workflow("matrix", () =>
  CI.all(checks.map((check) => check()), { concurrency: "unbounded", discard: true }))
