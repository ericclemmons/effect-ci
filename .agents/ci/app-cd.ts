import * as CI from "@effect-ci/ci";
import { deploy, validate } from "../ci.ts";

// The GitHub App enrollment's CI/CD (apps/effect-ci/src/monorepo-workflow.ts): the
// root checks, then the platform apps' deploy on main. Not .agents/ci.ts's default,
// which the Effect CI host runs on every push, main included.
// Only a push to main deploys; a remote (Dispatch) run on main validates.
const mainPush = CI.Condition.all(CI.Condition.event("Push"), CI.Condition.ref("refs/heads/main"));
const cicd = function* () {
  yield* validate;
  // In the plan (and the Slack bar) on every branch; runs on a main push only.
  yield* CI.when(mainPush, deploy);
};

export default CI.on({
  Push: cicd,
  Dispatch: cicd,
  PullRequest: () => validate,
});
