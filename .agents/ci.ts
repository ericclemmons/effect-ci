import * as CI from "@effect-ci/ci";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";

// App runtime deployments of the GitHub App enrollment. Test hosts in test/apps
// and the copy-out tutorial in examples/demo are not CD targets.
export const platformApps = ["github-actions-runner", "effect-ci"] as const;

const checkout = CI.step("checkout", function* () {
  const source = yield* CI.Source;
  return yield* source.checkout();
});

const install = CI.step("install", function* () {
  const workspace = yield* checkout;
  return yield* workspace.exec("pnpm install --frozen-lockfile");
}, { timeout: "10 minutes", retries: { limit: 0, delay: "1 second" }, checkpoint: "command" });

export const check = CI.step("check", function* () {
  const workspace = yield* install;
  yield* workspace.exec("pnpm check");
});

export const test = CI.step("test", function* () {
  const workspace = yield* install;
  // These tests start effect-ci and its tracer, which can't run inside another trace.
  yield* workspace.exec("node --test --test-concurrency=2 packages/*/src/*.test.ts apps/*/src/*.test.ts test/apps/*/src/*.test.ts scripts/*.test.ts examples/traced-cache/verification/*.test.ts", { trace: false });
}, { timeout: "30 minutes", checkpoint: "command" });

// Oracle tests (@tanstack/oracles): every package's laws, some run against real Git. See AGENTS.md.
// 20 minutes: on one GitHub runner it shares 4 vCPU with test, check and tutorial (10m timed out on fe316e8).
export const oracles = CI.step("oracles", function* () {
  const workspace = yield* install;
  // Like test: the oracles start effect-ci and its tracer, which can't run inside another trace.
  yield* workspace.exec("pnpm -r --if-present test:oracles", { trace: false });
}, { timeout: "20 minutes", checkpoint: "command" });

export const build = CI.step("build", function* () {
  const workspace = yield* install;
  return yield* workspace.exec("pnpm build");
});

export const tutorial = CI.step("test and build tutorial", function* () {
  const workspace = (yield* install).directory("examples/demo");
  yield* workspace.exec("pnpm test");
  yield* workspace.exec("pnpm build");
});

// Independent checks run together and each reports its failure; what yields
// validate waits for all of them.
export const validate = CI.all([check, test, oracles, build, tutorial]);

const deployments = platformApps.map(app => CI.step(`deploy ${app}`, function* () {
  yield* validate;
  const workspace = (yield* install).directory(`apps/${app}`);
  yield* workspace.exec("pnpm build");
  yield* workspace.exec("./node_modules/.bin/cf workers triggers deploy --prebuilt");
  return yield* workspace.exec("./node_modules/.bin/cf deploy --prebuilt");
  // effect-ci pushes five fresh container images; Cloudflare prepares each one
  // before the Worker upload. A deploy normally takes ~8.5 minutes, but one
  // image preparation alone has taken 11 minutes. 30 minutes is the Workflows
  // step maximum: https://developers.cloudflare.com/workflows/build/rules-of-workflows/#limit-timeouts-to-30-minutes-or-less
}, { timeout: "30 minutes", retries: { limit: 0, delay: "1 second" } }));

export const deploy = CI.step<void>("deploy", function* () {
  yield* validate;
  for (const deployment of deployments) yield* deployment;
});

// A flag going live is announced, with no checkout: its step never needs the tree.
// The topic is the host secret NTFY_TOPIC, granted to this step only.
const announce = (flag: string) => CI.step(`announce ${flag}`, function* () {
  const topic = Redacted.value(yield* CI.secret("NTFY_TOPIC"));
  yield* Effect.promise(() => fetch(`https://ntfy.sh/${topic}`, { method: "POST", body: `🚩 ${flag} is live` }));
});

// Each event runs its own handler; any other event runs nothing. Pushes, PRs and
// merge-queue candidates run the checks, on the Effect CI host too
// (.github/workflows/monorepo.yml pushes each PR and main there). Deploys aren't
// part of it: host.yml deploys the host, and the GitHub App enrollment adds
// `deploy` on main (ci/app-cd.ts).
export default CI.on({
  Push: () => validate,
  PullRequest: () => validate,
  MergeQueue: () => validate,
  FlagChanged: ({ flag, enabled }) => enabled ? announce(flag) : CI.ignore,
});
