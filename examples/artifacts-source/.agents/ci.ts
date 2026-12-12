import * as CI from "@effect-ci/ci"
import * as actions from "./ci/actions.ts"

export default CI.workflow("artifacts-source", () => actions.verify())
