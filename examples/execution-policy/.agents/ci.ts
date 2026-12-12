import * as CI from "@effect-ci/ci"

import * as actions from "./ci/actions.ts"

const workflow = CI.workflow("execution-policy", () => actions.flaky())

export default workflow
