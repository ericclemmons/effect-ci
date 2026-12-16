import * as CI from "effect-ci";

export const build = CI.action("build", function* () {
  const workspace = yield* CI.workspace;
  return () => workspace.exec("pnpm build");
});

export default CI.workflow("walkthrough", function* () {
  return yield* build();
});
