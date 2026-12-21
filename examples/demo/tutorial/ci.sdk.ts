import * as CI from "effect-ci";

export const build = CI.step("build", function* () {
  const workspace = yield* CI.workspace;
  return yield* workspace.exec("pnpm build");
});

export default CI.on({
  Push: () => build,
  MergeQueue: () => build,
});
