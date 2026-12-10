import * as CI from "@effect-ci/ci"
import * as actions from "./actions.ts"

export default CI.workflow("secret-outbound", () => actions.authenticate())
