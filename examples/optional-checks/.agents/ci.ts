import * as CI from "@effect-ci/ci"

import * as actions from "./ci/actions.ts"

const workflow = CI.workflow("optional-checks", () =>
  CI.all([actions.lint(), CI.optional(actions.format())], { concurrency: "unbounded" }))

export default workflow
