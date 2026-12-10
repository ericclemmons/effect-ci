import * as CI from "@effect-ci/ci"

import * as actions from "./actions.ts"

const workflow = CI.workflow("secure-secrets", () => actions.authenticate())

export default workflow
