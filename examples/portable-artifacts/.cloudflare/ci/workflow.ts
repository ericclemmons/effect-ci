import * as CI from "@effect-ci/ci"

import * as actions from "./actions.ts"

const workflow = CI.workflow("portable-artifacts", () => actions.deploy())

export default workflow
