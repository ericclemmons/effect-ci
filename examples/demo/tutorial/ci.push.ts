import * as CI from "effect-ci";

export const lint = CI.step("lint", function* () {
  const workspace = yield* CI.workspace;

  yield* workspace.exec("pnpm lint");
}).pipe(CI.check);

export const build = CI.step("build", function* () {
  const workspace = yield* CI.workspace;

  yield* workspace.exec("pnpm build");
});

export default CI.workflow("walkthrough", function* () {
  yield* CI.all([lint, build]);
});
