import * as CI from "effect-ci";
import {
  directoryDeployment,
  type DirectoryDeploymentReceipt,
} from "effect-ci/directory-deployment";
import { fileURLToPath, URL } from "node:url";

const site = directoryDeployment({
  directory: fileURLToPath(new URL("../.effect-ci/deployed-site", import.meta.url)),
  paths: [".cloudflare/output/**"],
});
export const local: CI.RunConfiguration = { workspaceChanges: site.changes };

export const lint = CI.check("lint", function* () {
  const workspace = yield* CI.workspace;
  return () => workspace.exec("pnpm exec vp lint --deny-warnings");
});

export const build = CI.step("build", function* () {
  const workspace = yield* CI.workspace;
  return yield* workspace.exec("pnpm build");
});

const deploy = CI.step<DirectoryDeploymentReceipt | undefined>(
  "publish local site",
  function* () {
    const workspace = yield* build;
    const approval = yield* CI.Approval;
    yield* approval.request({
      title: "Publish the walkthrough?",
      summary: "The build passed and its output changed.",
    });
    return yield* site.publish(workspace);
  },
);

export default CI.workflow("walkthrough", function* () {
  const source = yield* CI.Source;
  const changes = yield* source.changes();
  if (
    changes.status === "known" &&
    changes.paths.length > 0 &&
    changes.paths.every((path) => path.endsWith(".md"))
  )
    return;
  const [, workspace] = yield* CI.all([lint(), build]);
  if (!(yield* workspace.changed(".cloudflare/output/**"))) return;
  return yield* CI.when(
    CI.Condition.all(CI.Condition.event("Push"), CI.Condition.ref("refs/heads/main")),
    deploy,
  );
});
