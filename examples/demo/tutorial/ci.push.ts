import * as CI from "effect-ci";

export const lint = CI.step("lint", function* () {
  const workspace = yield* CI.workspace;

  yield* workspace.exec("pnpm lint");
});

export const build = CI.step("build", function* () {
  const workspace = yield* CI.workspace;

  yield* workspace.exec("pnpm build");
});

export default CI.on({
  Push: () => CI.all([lint, build]),
  MergeQueue: () => CI.all([lint, build]),
});
