import * as CI from "@effect-ci/ci"

import * as actions from "./ci/actions.ts"

const workflow = CI.workflow("secure-secrets", () => actions.authenticate())

export default workflow
