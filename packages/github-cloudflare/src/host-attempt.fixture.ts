import * as CI from "@effect-ci-testbed/ci";

/** Typechecked host program used by the local native adapter tests. */
export function hostAttemptProgram(fail = false, workspace = false, onBody = () => {}) {
  const prepare = CI.action<{ prepared: boolean }>(
    "prepare",
    () =>
      function* () {
        // The host plans the workflow first; count only executed bodies.
        if ((yield* CI.executionMode) === "execute") onBody();
        return { prepared: true };
      },
  );
  const test = CI.check("test", function* () {
    yield* prepare();
    return function* () {
      if ((yield* CI.executionMode) === "execute") onBody();
    };
  });
  const build = CI.action<CI.Workspace | string>("build", function* () {
    yield* test();
    return function* () {
      if ((yield* CI.executionMode) === "execute") onBody();
      if (fail) throw Error("Fixture build failure");
      return workspace
        ? CI.Workspace.remote("workspacescenario", "/workspace/repository")
        : "artifact-handle";
    };
  });
  return CI.workflow("attempt-fixture", () => build());
}
