import * as CI from "effect-ci";

const checkout = CI.action("checkout", function* () {
  const source = yield* CI.Source;
  return () => source.checkout();
});

const install = CI.action("install", function* () {
  const workspace = yield* checkout();
  return () => workspace.exec("pnpm install --frozen-lockfile", { cache: false });
});

const lint = CI.check(
  "lint",
  function* () {
    const workspace = yield* install();
    return () => workspace.exec("pnpm lint");
  },
  { reuse: true },
);

const build = CI.action("build", function* () {
  const workspace = yield* install();
  return () => workspace.exec("pnpm build");
});

const deploy = CI.action("deploy", function* () {
  const [, workspace] = yield* CI.all([lint(), build()], { concurrency: "unbounded" });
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
