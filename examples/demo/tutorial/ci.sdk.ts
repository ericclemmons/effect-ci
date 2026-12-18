import * as CI from "effect-ci";

export const build = CI.step("build", function* () {
  const workspace = yield* CI.workspace;
  return yield* workspace.exec("pnpm build");
});

export default CI.workflow("walkthrough", function* () {
  return yield* build;
});
