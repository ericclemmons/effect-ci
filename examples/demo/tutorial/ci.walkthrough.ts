import * as CI from "effect-ci";

const lint = CI.check("lint", function* () {
  const workspace = yield* CI.workspace;
  return () => workspace.exec("pnpm lint");
});

const build = CI.action("build", function* () {
  const workspace = yield* CI.workspace;
  return () => workspace.exec("pnpm build");
});

const deploy = CI.action("deploy", function* () {
  const [, workspace] = yield* CI.all([lint(), build()]);
  return function* () {
    const approval = yield* CI.Approval;
    yield* approval.request({
      title: "Ship it?",
      summary: "Lint and build passed.",
    });
    yield* CI.secret("CLOUDFLARE_API_TOKEN");
    return yield* workspace.exec("pnpm exec cf deploy", { cache: false });
  };
});

export default CI.workflow("walkthrough", function* () {
  return yield* deploy();
});
