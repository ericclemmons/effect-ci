import * as CI from "effect-ci";

export const rollback = CI.step("rollback", function* () {
  const workspace = yield* CI.Workspace;

  yield* workspace.exec('echo "triggered the rollback"');
});

export const deploy = CI.step(
  "deploy",
  function* () {
    const workspace = yield* CI.Workspace;

    yield* workspace.exec("sleep 1 && exit 1");
  },
  { rollback },
);

export default CI.workflow("walkthrough", function* () {
  yield* deploy;
});
