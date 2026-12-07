import * as CI from "@effect-ci-testbed/ci";

// App runtime deployments. Public docs publish completed main-check snapshots
// through .github/workflows/docs.yml. Test hosts in test/apps and
// the copy-out tutorial in examples/demo are not CD targets.
export const platformApps = ["github-actions-runner", "effect-ci"] as const;

const checkout = CI.action("checkout", function* () {
  const source = yield* CI.Source;
  return () => source.checkout();
});

// These steps start Vite+ and effect-ci themselves, and fspy can't trace inside a trace on
// Linux (Vite+ fails with "os error 22"; effect-ci-trace refuses an outer session), so run
// them uncached, as they ran before effect-ci-trace.
const untraced = { cache: false } as const;

const install = CI.action("install", function* () {
  const workspace = yield* checkout();
  return () => workspace.exec("pnpm install --frozen-lockfile", { cache: false });
}, { timeout: "10 minutes", retries: { limit: 0, delay: "1 second" }, checkpoint: "command" });

export const check = CI.check("check", function* () {
  const workspace = yield* install();
  return () => workspace.exec("pnpm check", untraced);
});

export const test = CI.check("test", function* () {
  const workspace = yield* install();
  return () => workspace.exec("node --test --test-concurrency=2 packages/*/src/*.test.ts apps/*/src/*.test.ts test/apps/*/src/*.test.ts scripts/*.test.ts", untraced);
}, { timeout: "30 minutes", checkpoint: "command" });

// Oracle tests (@tanstack/oracles): every package's laws, some run against real Git. See AGENTS.md.
export const oracles = CI.check("oracles", function* () {
  const workspace = yield* install();
  return () => workspace.exec("pnpm -r --if-present test:oracles", untraced);
}, { timeout: "10 minutes", checkpoint: "command" });

export const build = CI.action("build", function* () {
  const workspace = yield* install();
  return () => workspace.exec("pnpm build", untraced);
});

export const tutorial = CI.check("test and build tutorial", function* () {
  const workspace = (yield* install()).directory("examples/demo");
  return function* () {
    yield* workspace.exec("pnpm test", untraced);
    yield* workspace.exec("pnpm build", untraced);
  };
});

const validate = () => CI.parallel([check(), test(), oracles(), build(), tutorial()]);

const deployments = platformApps.map(app => CI.action(`deploy ${app}`, function* () {
  yield* validate();
  const workspace = (yield* install()).directory(`apps/${app}`);
  return function* () {
    yield* workspace.exec("pnpm build", untraced);
    yield* workspace.exec("./node_modules/.bin/cf workers triggers deploy --prebuilt", { cache: false });
    return yield* workspace.exec("./node_modules/.bin/cf deploy --prebuilt", { cache: false });
  };
  // effect-ci pushes five fresh container images; Cloudflare prepares each one
  // before the Worker upload. A deploy normally takes ~8.5 minutes, but one
  // image preparation alone has taken 11 minutes. 30 minutes is the Workflows
  // step maximum: https://developers.cloudflare.com/workflows/build/rules-of-workflows/#limit-timeouts-to-30-minutes-or-less
}, { timeout: "30 minutes", retries: { limit: 0, delay: "1 second" } }));

export const deploy = CI.action<void>("deploy", function* () {
  yield* validate();
  return function* () {
    for (const deployment of deployments) yield* deployment();
  };
});

export default CI.workflow("monorepo", function* () {
  yield* validate();
  yield* CI.when(CI.Condition.all(
    CI.Condition.event("push"), CI.Condition.ref("refs/heads/main"),
  ), deploy());
});
