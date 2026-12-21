import * as CI from "effect-ci";

export const build = CI.step("build", function* () {
  const workspace = yield* CI.workspace;
  return yield* workspace.exec("pnpm exec tsc -b && pnpm exec vp build");
});

export default CI.on({
  Push: () => build,
  MergeQueue: () => build,
});
