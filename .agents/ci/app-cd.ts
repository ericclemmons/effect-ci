import * as CI from "@effect-ci/ci";
import { deploy, validate } from "../ci.ts";

// The GitHub App enrollment's CI/CD (apps/effect-ci/src/monorepo-workflow.ts): the
// root checks, then the platform apps' deploy on main. Not .agents/ci.ts's default,
// which the Effect CI host runs on every push, main included.
export default CI.workflow("monorepo", function* () {
  yield* validate();
  yield* CI.when(CI.Condition.all(
    CI.Condition.event("Push"), CI.Condition.ref("refs/heads/main"),
  ), deploy);
});
