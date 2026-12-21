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

// Tests and oracles start effect-ci and its tracer, which can't run inside another trace, so
// they run untraced and rerun on every change. They mostly wait (workerd, git, child processes),
// so each runs as shards in Containers of their own, at once: scripts/test.ts splits the test
// files by measured time (scripts/test-weights.json); scripts/oracles.ts splits the oracle tests
// by name. Every test runs in exactly one shard. Each shard is an export of its own: the host
// runs each exported step as a check (`effect-ci run test1`).
const testShards = 6
const testNames = Array.from({ length: testShards }, (_, index) => `test ${index + 1} of ${testShards}`)
const tests = testNames.map((name, index) => CI.step(name, function* () {
  const workspace = yield* install;
  yield* workspace.exec(`node scripts/test.ts ${index + 1}/${testShards}`, { trace: false });
}, { timeout: "30 minutes", checkpoint: "command" }));

// Oracle tests (@tanstack/oracles): every package's laws, some run against real Git. See AGENTS.md.
const oracleShards = 6
const oracleNames = Array.from({ length: oracleShards }, (_, index) => `oracles ${index + 1} of ${oracleShards}`)
const oracles = oracleNames.map((name, index) => CI.step(name, function* () {
  const workspace = yield* install;
  yield* workspace.exec(`node scripts/oracles.ts ${index + 1}/${oracleShards}`, { trace: false });
}, { timeout: "20 minutes", checkpoint: "command" }));

export const [test1, test2, test3, test4, test5, test6] = tests;
export const [oracles1, oracles2, oracles3, oracles4, oracles5, oracles6] = oracles;

/** Every check's step name, in order (what validate runs, below). */
export const checkNames = ["check", ...testNames, ...oracleNames, "build", "test and build tutorial"];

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
export const validate = CI.all([check, ...tests, ...oracles, build, tutorial]);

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
