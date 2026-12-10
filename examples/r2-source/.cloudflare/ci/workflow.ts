import * as CI from "@effect-ci/ci"
import * as actions from "./actions.ts"

export default CI.workflow("r2-source", () => actions.verify())
