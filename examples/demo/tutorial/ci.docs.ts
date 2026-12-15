import * as CI from "effect-ci";

export const build = CI.action("build", function* () {
  const workspace = yield* CI.Workspace;
  return () => workspace.exec("pnpm build");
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
  return yield* build();
});
