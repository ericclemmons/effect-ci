import * as CI from "@effect-ci/ci"

import * as actions from "./ci/actions.ts"

const workflow = CI.workflow("exported-actions", () => actions.check())

export { check } from "./ci/actions.ts"
export default workflow
