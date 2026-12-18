import * as CI from "effect-ci";

export const build = CI.step("build", function* () {
  const workspace = yield* CI.workspace;
  return yield* workspace.exec("pnpm build");
});

export default CI.workflow("walkthrough", function* () {
  const source = yield* CI.Source;
  const changes = yield* source.changes();
  if (
    changes.status === "known" &&
    changes.paths.length > 0 &&
    changes.paths.every((path) => path.endsWith(".md"))
  )
    return;
  return yield* build;
});
