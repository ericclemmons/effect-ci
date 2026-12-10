import * as CI from "@effect-ci/ci"
import * as actions from "./actions.ts"
export default CI.workflow("durable-object-source", () => actions.verify())
