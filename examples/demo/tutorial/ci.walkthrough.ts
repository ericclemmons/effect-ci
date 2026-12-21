import * as CI from "effect-ci";

export const lint = CI.step("lint", function* () {
  const workspace = yield* CI.workspace;

  yield* workspace.exec("pnpm lint");
});

export const build = CI.step("build", function* () {
  const workspace = yield* CI.workspace;

  return yield* workspace.exec("pnpm build");
});

export const deploy = CI.step("deploy", function* () {
  const approval = yield* CI.Approval;
  const [, workspace] = yield* CI.all([lint, build]);

  yield* approval.request({
    title: "Ship it?",
    summary: "Lint and build passed.",
  });
  // The commands after this line get CLOUDFLARE_API_TOKEN in their environment.
  yield* CI.env("CLOUDFLARE_API_TOKEN");
  yield* workspace.exec("pnpm exec cf deploy --prebuilt");
});

export default CI.on({
  Push: function* () {
    yield* CI.all([lint, build]);
    yield* CI.when(CI.Condition.ref("refs/heads/main"), deploy);
  },
  MergeQueue: () => CI.all([lint, build]),
});
