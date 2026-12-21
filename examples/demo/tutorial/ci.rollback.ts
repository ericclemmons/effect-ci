import * as CI from "effect-ci";

export const announceRollback = CI.step("announce rollback", function* () {
  const workspace = yield* CI.workspace;

  yield* workspace.exec('echo "Release rolled back"');
});

export const announce = CI.step("announce", function* () {
  const workspace = yield* CI.workspace;

  yield* workspace.exec('echo "Release started"');
}).pipe(CI.rollback(announceRollback));

export const build = CI.step("build", function* () {
  const workspace = yield* CI.workspace;

  return yield* workspace.exec("pnpm build");
});

export const deleteBuild = CI.step("delete build", function* () {
  const workspace = yield* CI.workspace;

  yield* workspace.exec('rm -rf .cloudflare/output && echo "Deleted the build"');
});

export const deploy = CI.step(
  "deploy",
  function* () {
    const workspace = yield* build;

    yield* workspace.exec('echo "Deploying…" && exit 1');
  },
  { retries: { limit: 2, delay: 0 } },
).pipe(CI.rollback(deleteBuild));

export default CI.on({
  Push: function* () {
    yield* announce;
    yield* deploy;
  },
  MergeQueue: () => build,
});
