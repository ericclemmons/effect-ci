import * as CI from "@effect-ci/ci";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";

// App runtime deployments of the GitHub App enrollment. Test hosts in test/apps
// and the copy-out tutorial in examples/walkthrough are not CD targets.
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

// Tests mostly wait (workerd, git, child processes), so they run in Containers of their own, at once.
// The groups in scripts/test-groups.json hold tests that read much the same: each is traced, and reruns
// only when something its tests read changed. The rest runs untraced, on every commit: tests that start
// effect-ci's tracer, which can't run inside another trace, or that read the whole repository. It is
// split by measured time (scripts/test-weights.json). Every test runs in exactly one step, and each step
// is an export of its own: the host runs each exported step as a check (`effect-ci run test1`).
const group = (name: string) => CI.step(`test ${name}`, function* () {
  const workspace = yield* install;
  yield* workspace.exec(`node scripts/test.ts ${name}`);
}, { timeout: "30 minutes", checkpoint: "command" });
export const testSmall = group("small");
export const testSdk = group("sdk");
export const testHost = group("host");
export const testApps = group("apps");
export const testSetup = group("setup");

/** Setup and teardown as a release ships them: the bundle with Alchemy inside, on a fake Cloudflare account. */
export const testPackage = CI.step("test package", function* () {
  const workspace = (yield* install).directory("packages/effect-ci");
  yield* workspace.exec("node build.ts");
  yield* workspace.exec("pnpm test:setup");
}, { timeout: "30 minutes", checkpoint: "command" });

// Three shards: on a runner of its own each of two took about 8 minutes, the other checks at most 2.5.
const shards = [1, 2, 3] as const
const tests = shards.map(shard => CI.step(`test ${shard} of ${shards.length}`, function* () {
  const workspace = yield* install;
  yield* workspace.exec(`node scripts/test.ts rest ${shard}/${shards.length}`, { trace: false });
}, { timeout: "30 minutes", checkpoint: "command" }));
export const [test1, test2, test3] = tests;

// Oracle tests (@tanstack/oracles): every package's laws, some run against real Git. See AGENTS.md.
// A smoke test after each release (afterRelease, below), not a check on every change: they hold up no
// pull request, merge or release.
export const oraclesTraced = CI.step("oracles traced", function* () {
  const workspace = yield* install;
  yield* workspace.exec("node scripts/oracles.ts traced");
}, { timeout: "30 minutes", checkpoint: "command" });
const oracleShards = [1, 2] as const
const oracles = oracleShards.map(shard => CI.step(`oracles ${shard} of ${oracleShards.length}`, function* () {
  const workspace = yield* install;
  yield* workspace.exec(`node scripts/oracles.ts rest ${shard}/${oracleShards.length}`, { trace: false });
}, { timeout: "30 minutes", checkpoint: "command" }));
export const [oracles1, oracles2] = oracles;

/** Every check's step name, in order (what validate runs, below). */
export const checkNames = ["check", "test small", "test sdk", "test host", "test apps", "test setup", "test package", ...shards.map(shard => `test ${shard} of ${shards.length}`),
  "build", "test and build tutorial"];

export const build = CI.step("build", function* () {
  const workspace = yield* install;
  return yield* workspace.exec("pnpm build");
});

export const tutorial = CI.step("test and build tutorial", function* () {
  const workspace = (yield* install).directory("examples/walkthrough");
  yield* workspace.exec("pnpm test");
  yield* workspace.exec("pnpm build");
});

// Independent checks run together and each reports its failure; what yields
// validate waits for all of them.
export const validate = CI.all([check, testSmall, testSdk, testHost, testApps, testSetup, testPackage, ...tests, build, tutorial]);

// After each release, once, on main as it is then (a dispatch: publish.yml starts it on GitHub; the run names the commit).
export const afterRelease = CI.all([oraclesTraced, ...oracles]);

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

// The Effect CI host this repository runs on deploys itself: on a commit it landed on main, this step
// runs `alchemy deploy` for the host (apps/effect-ci). Its credentials are the host's own HOST_*
// secrets (apps/effect-ci/infrastructure.ts selfDeploySecrets), which the host grants only to
// landed main runs. It runs in an image with Docker, so a changed CI.image deploys from the host too.
// Reused like any step when its inputs are unchanged; when a host deploy restarts the run, the
// relaunched step's deploy finds nothing to change.
const hostSecrets = ["HOST_DEPLOY_TOKEN", "HOST_TOKEN_ISSUER", "HOST_OPERATOR_EMAILS"];
// Not `yield* validate` here: the Push handler runs it first, so the host checks it once, as its own
// checks, and this step's Container runs only the deploy (a dependency would rerun every untraced test in it).
export const deployHost = CI.step("deploy host", function* () {
  // Docker, so a deploy can build a changed CI.image. Only a landed main run reaches this step:
  // the host starts that run in this image (its checks replay from the queue run's receipts).
  yield* CI.image(new URL("./ci/deploy-host.Dockerfile", import.meta.url));
  for (const name of [...hostSecrets, "EFFECT_CI_HOST_NAME", "EFFECT_CI_DEPLOY_ACCOUNT_ID", "EFFECT_CI_HOST_REPOSITORY"]) yield* CI.env(name);
  const workspace = (yield* install).directory("apps/effect-ci");
  return yield* workspace.exec([
    'CI=true EFFECT_CI_SELF_DEPLOY=1 EFFECT_CI_STATE_STORE=cloudflare',
    'CLOUDFLARE_API_TOKEN="$HOST_DEPLOY_TOKEN" EFFECT_CI_TOKEN_ISSUER="$HOST_TOKEN_ISSUER"',
    'EFFECT_CI_OPERATOR_EMAILS="$HOST_OPERATOR_EMAILS" CLOUDFLARE_ACCOUNT_ID="$EFFECT_CI_DEPLOY_ACCOUNT_ID" EFFECT_CI_WORKER_NAME="$EFFECT_CI_HOST_NAME"',
    'pnpm exec alchemy deploy --stage "$EFFECT_CI_HOST_NAME" --yes',
  ].join(" "));
  // The deploy builds the repository browser and bundles the Worker: in the default 4 GiB it peaked
  // at 3.99 GiB and the Container killed it (effect-ci-checks, 2026-12-21).
}, { timeout: "30 minutes", retries: { limit: 0, delay: "1 second" }, memory: "8 GiB" });

const mainPush = CI.Condition.all(CI.Condition.event("Push"), CI.Condition.ref("refs/heads/main"));

// A flag going live is announced, with no checkout: its step never needs the tree.
// The topic is the host secret NTFY_TOPIC, granted to this step only.
const announce = (flag: string) => CI.step(`announce ${flag}`, function* () {
  const topic = Redacted.value(yield* CI.secret("NTFY_TOPIC"));
  yield* Effect.promise(() => fetch(`https://ntfy.sh/${topic}`, { method: "POST", body: `🚩 ${flag} is live` }));
});

// Each event runs its own handler; any other event runs nothing. Pushes, PRs and
// merge-queue candidates run the checks; a push to main (a commit the host landed)
// then deploys the host. The GitHub App enrollment adds `deploy` on main (ci/app-cd.ts).
export default CI.on({
  Push: function* () {
    yield* validate;
    yield* deployHost.pipe(CI.when(mainPush));
  },
  PullRequest: validate,
  MergeQueue: validate,
  Dispatch: afterRelease,
  FlagChanged: ({ flag, enabled }) => enabled ? announce(flag) : Effect.void,
});
