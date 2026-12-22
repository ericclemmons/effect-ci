import * as CI from "@effect-ci/ci"
import * as Effect from "effect/Effect"
const sh = (command: string) => function* () { const source = yield* CI.Source; yield* (yield* source.checkout()).exec(command) }
export const lint = CI.step("lint", sh("true"))
export const unitTests = CI.step("unit-tests", sh("exit 7"))
export const nightly = CI.workflow("nightly", function* () { yield* unitTests.pipe(CI.when(CI.Condition.event("Schedule"))) })
export default CI.workflow("ci", function* () { yield* CI.all([lint, unitTests]) })
