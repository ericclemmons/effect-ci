import * as CI from "effect-ci";

const lint = CI.step("lint", function* () {
  const workspace = yield* CI.workspace;
  return yield* workspace.exec("pnpm lint");
}).pipe(CI.check);

const build = CI.step("build", function* () {
  const workspace = yield* CI.workspace;
  return yield* workspace.exec("pnpm build");
});

const deploy = CI.step("deploy", function* () {
  const [, workspace] = yield* CI.all([lint, build]);
  const approval = yield* CI.Approval;
  yield* approval.request({
    title: "Ship it?",
    summary: "Lint and build passed.",
  });
  yield* CI.secret("CLOUDFLARE_API_TOKEN");
  return yield* workspace.exec("pnpm exec cf deploy");
});

export default CI.workflow("walkthrough", function* () {
  return yield* deploy;
});
