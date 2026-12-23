import assert from "node:assert/strict";
import test from "node:test";
import { refuseOlder } from "../live-settings.ts";
import { signIn } from "../sign-in.ts";
import { setup } from "./kept-settings.fixture.ts";

const chosen = { EFFECT_CI_INSTANCE_TYPE: "standard-4", EFFECT_CI_MAX_RUNS: "5", EFFECT_CI_RUN_CONTAINERS: "7", EFFECT_CI_MAX_CONTAINERS: "40", EFFECT_CI_DEPENDENCY_IMAGES: "0",
  EFFECT_CI_DEPLOY_REFS: "refs/heads/release", EFFECT_CI_PROJECT_ROOT: "examples/tutorial", EFFECT_CI_ARTIFACTS_NAMESPACE: "code", EFFECT_CI_OPERATOR_EMAILS: "a@example.invalid,b@example.invalid",
  EFFECT_CI_WORKSPACE_IMAGE: `registry.cloudflare.com/${"0".repeat(32)}/tools@sha256:${"a".repeat(64)}`, EFFECT_CI_DEPLOY_FROM_MAIN: "1" };
/** The host an earlier setup left, then changed on Cloudflare. */
const changed = (live: unknown, change: (host: any) => void) => { const host = structuredClone(live); change(host); return host; };
const [a, b, c] = ["a@example.invalid", "b@example.invalid", "c@example.invalid"];

test("setup again with no flags changes no setting; a flag changes only its own", async () => {
  const first = await setup(chosen);
  assert.equal(first.status, 0, first.stderr);
  assert.deepEqual([first.settings.EFFECT_CI_INSTANCE_TYPE, first.settings.maxRuns, first.settings.EFFECT_CI_MAX_CONTAINERS, first.settings.tokens],
    ["standard-4", 5, "40", ["DeployToken", "TokenIssuer"]]);
  const again = await setup({}, first.live);
  assert.equal(again.status, 0, again.stderr);
  assert.deepEqual(again.settings, first.settings);
  // And from there, once more: what it kept, it also wrote back.
  assert.deepEqual((await setup({ EFFECT_CI_MAX_RUNS: "9" }, again.live)).settings, { ...first.settings, maxRuns: 9 });
  const { EFFECT_CI_INSTANCE_TYPE: _, ...others } = first.settings;
  assert.deepEqual((await setup({ EFFECT_CI_INSTANCE_TYPE: "default" }, first.live)).settings, others);
  const { EFFECT_CI_DEPENDENCY_IMAGES: off, ...without } = first.settings;
  assert.equal(off, "0");
  assert.deepEqual((await setup({ EFFECT_CI_DEPENDENCY_IMAGES: "1" }, first.live)).settings, without);
});

test("a host set up when only main could deploy lets each repository's default branch deploy after an update; a ref someone chose stays", async () => {
  const old = await setup({ EFFECT_CI_DEPLOY_REFS: "refs/heads/main" });
  assert.equal(old.settings.EFFECT_CI_DEPLOY_REFS, "refs/heads/main");
  assert.equal((await setup({}, old.live)).settings.EFFECT_CI_DEPLOY_REFS, undefined);
  const own = await setup({ EFFECT_CI_DEPLOY_REFS: "refs/heads/none" });
  assert.equal((await setup({}, own.live)).settings.EFFECT_CI_DEPLOY_REFS, "refs/heads/none");
});

test("setup with only a secret changes no setting: size, limits, people, image and tokens stay", async () => {
  const first = await setup({ ...chosen, EFFECT_CI_SECRET_OTHER: "x" });
  const rotated = await setup({ EFFECT_CI_SECRET_TOKEN: "new" }, first.live);
  assert.equal(rotated.status, 0, rotated.stderr);
  // It writes only this secret; Cloudflare keeps the others (packages/alchemy-cloudflare/src/providers.test.ts).
  assert.deepEqual(rotated.settings, { ...first.settings, secrets: ["EFFECT_CI_SECRET_TOKEN"] });
  // A login that can't manage account tokens: the deploy would leave the host's out, which deletes it.
  const weak = { EFFECT_CI_SECRET_TOKEN: "new", SETUP_WEAK_LOGIN: "1" }, plain = await setup({}), stopped = await setup(weak, plain.live);
  assert.notEqual(stopped.status, 0);
  assert.match(stopped.stderr, /would delete the host's Containers token, which builds CI\.images\. Nothing was changed\./);
  assert.deepEqual((await setup(weak)).settings.tokens, [], "a new host does without");
});

test("setup refuses a list of hosts that isn't host names, before it changes anything", async () => {
  const refused = await setup({ EFFECT_CI_SECRET_API_TOKEN: "canary", EFFECT_CI_SECRET_HOSTS_API_TOKEN: "https://me:canary@api.example.com" });
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /EFFECT_CI_SECRET_HOSTS_API_TOKEN can't be used, so nothing was changed: it holds something that isn't a plain host name/);
  assert.doesNotMatch(refused.stderr, /canary/);
});

test("a host that deploys itself keeps its settings, from its own deploy and from a setup on any computer", async () => {
  const first = await setup({ ...chosen, EFFECT_CI_SELF_DEPLOY: "1", EFFECT_CI_STATE_STORE: "cloudflare" });
  assert.equal(first.status, 0, first.stderr);
  assert.ok(first.settings.secrets.includes("EFFECT_CI_SECRET_HOST_DEPLOY_TOKEN"));
  // `deploy host` (.agents/ci.ts): what it sets, and nothing else.
  const landing = await setup({ CI: "true", EFFECT_CI_SELF_DEPLOY: "1", EFFECT_CI_STATE_STORE: "cloudflare", EFFECT_CI_TOKEN_ISSUER: "issuer",
    EFFECT_CI_OPERATOR_EMAILS: chosen.EFFECT_CI_OPERATOR_EMAILS, EFFECT_CI_WORKER_NAME: "effect-ci" }, first.live);
  assert.equal(landing.status, 0, landing.stderr);
  assert.deepEqual(landing.settings, first.settings);
  assert.deepEqual((await setup({}, first.live)).settings, first.settings);
});

test("--no-deploy-from-main deletes the tokens, and the next setup doesn't bring them back", async () => {
  const first = await setup({ EFFECT_CI_DEPLOY_FROM_MAIN: "1", EFFECT_CI_SELF_DEPLOY: "1", EFFECT_CI_STATE_STORE: "cloudflare" });
  const off = await setup({ EFFECT_CI_DEPLOY_FROM_MAIN: "0" }, first.live);
  assert.deepEqual(off.settings.tokens, ["ContainersToken"], off.stderr);
  assert.deepEqual((await setup({}, off.live)).settings.tokens, ["ContainersToken"]);
});

test("a new host gets the defaults; a host whose settings can't be read is left alone", async () => {
  const fresh = await setup({});
  assert.deepEqual([fresh.settings.maxRuns, fresh.settings.EFFECT_CI_MAX_CONTAINERS, fresh.settings.operators, fresh.settings.tokens], [20, "20", ["members", "login@example.invalid"], ["ContainersToken"]], fresh.stderr);
  assert.equal(budget(fresh), 10);
  const unreadable = await setup({}, "unreadable");
  assert.notEqual(unreadable.status, 0);
  assert.match(unreadable.stderr, /Could not read effect-ci's current settings, so nothing was changed/);
});

test("an older version never replaces a newer host, from setup or from a landing, unless told to", async () => {
  const host = await setup({ SETUP_VERSION: "0.1.200" });
  assert.equal(host.settings.EFFECT_CI_HOST_VERSION, "0.1.200", host.stderr);
  const older = await setup({ SETUP_VERSION: "0.1.95" }, host.live);
  assert.notEqual(older.status, 0);
  assert.match(older.stderr, /Host effect-ci runs version 0\.1\.200, and this CLI is the older 0\.1\.95\. Nothing was changed\.\nRun this instead, with the same flags:\n {2}npm i -g effect-ci && ci setup --name effect-ci\nTo roll back on purpose, add --allow-older\./);
  assert.equal((await setup({ SETUP_VERSION: "0.1.95", EFFECT_CI_ALLOW_OLDER: "1" }, host.live)).settings.EFFECT_CI_HOST_VERSION, "0.1.95");

  // `deploy host` deploys this checkout, whose version is lower than 99.0.0.
  const landing = { CI: "true", EFFECT_CI_SELF_DEPLOY: "1", EFFECT_CI_STATE_STORE: "cloudflare", EFFECT_CI_TOKEN_ISSUER: "issuer", EFFECT_CI_OPERATOR_EMAILS: "a@example.invalid" };
  const newer = await setup({ SETUP_VERSION: "99.0.0" });
  const behind = await setup(landing, newer.live);
  assert.notEqual(behind.status, 0);
  assert.match(behind.stderr, /runs version 99\.0\.0, and this commit is the older [\d.]+\. Nothing was changed\.\nDeploy a commit that has 99\.0\.0 or later, or run:\n {2}npm i -g effect-ci && ci setup --name effect-ci\n/);
  assert.equal((await setup({ ...landing, EFFECT_CI_ALLOW_OLDER: "1" }, newer.live)).status, 0);
});

/** Undefined when it deploys, or why not. */
const refusal = (live: string | undefined, own: string, kind: "prebuilt" | "source" = "prebuilt") => {
  try { return refuseOlder({}, "effect-ci", live, own, kind); } catch (error) { return (error as Error).message; }
};

test("versions compare as releases do, prereleases included", async () => {
  const ascending = ["0.1.199", "0.1.200-beta.1", "0.1.200-beta.2", "0.1.200-beta.10", "0.1.200-rc.1", "0.1.200", "0.1.201-beta.1", "0.1.201", "0.2.0", "0.9.9", "0.10.0", "1.0.0"];
  for (const [index, live] of ascending.entries()) for (const [other, own] of ascending.entries())
    assert.equal(refusal(live, own) !== undefined, other < index, `${own} over ${live}`);
  assert.match(refusal("0.1.200-beta.2", "0.1.200-beta.1")!, /npm i -g effect-ci@0\.1\.200-beta\.2 && ci setup/);
});

test("a host deployed from source is replaced only by a later release, and is never told to run its own number", async () => {
  const said = refusal("0.1.199+470d4fc7", "0.1.199")!;
  assert.match(said, /runs version 0\.1\.199 with later commits, up to 470d4fc7, and this CLI is the older 0\.1\.199\. Nothing was changed\.\n.*\n {2}npm i -g effect-ci && ci setup --name effect-ci    # needs a release after 0\.1\.199\n/);
  assert.equal(refusal("0.1.199+470d4fc7", "0.1.200"), undefined);
  // The next commits on main have the same number.
  assert.equal(refusal("0.1.199+470d4fc7", "0.1.199+6db4f126", "source"), undefined);
  assert.equal(refusal("0.1.199", "0.1.199+470d4fc7", "source"), undefined);
  assert.match(refusal("0.1.200+470d4fc7", "0.1.199+6db4f126", "source")!, /this commit is the older 0\.1\.199\. .*\n.*\n {2}npm i -g effect-ci && ci setup --name effect-ci    # needs a release after 0\.1\.200/);
  // A real deploy from this checkout records its commit.
  const host = await setup({ CI: "true", EFFECT_CI_SELF_DEPLOY: "1", EFFECT_CI_STATE_STORE: "cloudflare", EFFECT_CI_TOKEN_ISSUER: "issuer", EFFECT_CI_OPERATOR_EMAILS: "a@example.invalid" });
  const [number, commit] = host.settings.EFFECT_CI_HOST_VERSION.split("+");
  assert.match(commit, /^[0-9a-f]{12}$/, host.stderr);
  assert.match((await setup({ SETUP_VERSION: number }, host.live)).stderr, new RegExp(`with later commits, up to ${commit}, `));
});

test("a host whose version can't be read is left alone, and setup says how to go on", async () => {
  for (const [live, says] of [["", "not recorded"], ["latest", "latest"]] as const)
    assert.equal(refusal(live, "0.1.95"), `Can't tell whether this CLI (0.1.95) is older than host effect-ci, whose version is ${says}. Nothing was changed.\nTo deploy it anyway, add --allow-older.`);
  assert.equal(refusal(undefined, "0.1.95"), undefined, "a new host");
  const host = structuredClone((await setup({ SETUP_VERSION: "0.1.200" })).live) as any;
  host.worker.bindings = host.worker.bindings.filter((binding: { name: string }) => !["EFFECT_CI_HOST_VERSION", "EFFECT_CI_CLI_VERSION", "EFFECT_CI_FIRST_BUDGET"].includes(binding.name));
  assert.match((await setup({ SETUP_VERSION: "0.1.201" }, host)).stderr, /whose version is not recorded\. Nothing was changed/);
  const anyway = await setup({ SETUP_VERSION: "0.1.201", EFFECT_CI_ALLOW_OLDER: "1" }, host);
  assert.deepEqual([anyway.settings.EFFECT_CI_HOST_VERSION, budget(anyway)], ["0.1.201", undefined], "still no new host, which would get a budget");
});

test("a host that names only its CLI version, as one deployed before this did, is protected too", async () => {
  const host = { ...((await setup({ SETUP_VERSION: "0.1.200" })).live as any) };
  host.worker.bindings = host.worker.bindings.filter((binding: { name: string }) => binding.name !== "EFFECT_CI_HOST_VERSION");
  assert.match((await setup({ SETUP_VERSION: "0.1.95" }, host)).stderr, /runs version 0\.1\.200/);
});

test("whoever was removed from the host on Cloudflare stays out, on its own next deploy and on a rerun of setup", async () => {
  const first = await setup({ ...chosen, EFFECT_CI_SELF_DEPLOY: "1", EFFECT_CI_STATE_STORE: "cloudflare" });
  const removed = changed(first.live, host => { host.applications[1].policies[0].include = [{ email: { email: a } }]; });
  // `deploy host` holds the list the host was last deployed with, which still names b.
  const landing = await setup({ CI: "true", EFFECT_CI_SELF_DEPLOY: "1", EFFECT_CI_STATE_STORE: "cloudflare", EFFECT_CI_TOKEN_ISSUER: "issuer",
    EFFECT_CI_OPERATOR_EMAILS: `${a},${b}`, EFFECT_CI_WORKER_NAME: "effect-ci" }, removed);
  assert.deepEqual(landing.settings.operators, [a], landing.stderr);
  assert.match(landing.stderr, /changed on Cloudflare, and stays that way: a@example\.invalid; not let back in: b@example\.invalid/);
  assert.deepEqual((await setup({}, removed)).settings.operators, [a]);
  // Only --email changes it (host-access.test.ts: and says how, once it did).
  const asked = await setup({ EFFECT_CI_OPERATOR_EMAILS: `${b},${c}`, EFFECT_CI_OPERATORS_CHOSEN: "emails" }, removed);
  assert.deepEqual(asked.settings.operators, [b, c]);
});

test("access setup can't write the same again stops it; a renamed application or policy doesn't", async () => {
  const { live } = await setup({ EFFECT_CI_OPERATOR_EMAILS: `${a},${b}` });
  const renamed = changed(live, host => { host.applications[1].name = "My CI"; host.applications[1].policies[0].name = "team"; });
  assert.deepEqual((await setup({}, renamed)).settings.operators, [a, b]);
  const domain = changed(live, host => host.applications[1].policies[0].include.push({ email_domain: { domain: "example.invalid" } }));
  const stopped = await setup({}, domain);
  assert.notEqual(stopped.status, 0);
  assert.match(stopped.stderr, /Can't keep who may sign in to effect-ci as it is: its Access policy "operators" has rules other than emails and this account's members\. Nothing was changed\.[^]*ci setup --name effect-ci --email <address>/);
  assert.deepEqual((await setup({ EFFECT_CI_OPERATOR_EMAILS: a, EFFECT_CI_OPERATORS_CHOSEN: "emails" }, domain)).settings.operators, [a]);

  const access = (change: (policies: any[]) => void) => { const { applications } = structuredClone(live) as any; change(applications[1].policies); return signIn(applications[1], "0".repeat(32)); };
  assert.deepEqual(access(() => {}), { emails: [a, b], members: false });
  assert.deepEqual([
    access(all => { all[0].require = [{ auth_method: { auth_method: "mfa" } }]; }),
    access(all => { all[0].exclude = [{ email: { email: b } }]; }),
    access(all => all.unshift({ name: "contractors", decision: "deny", include: [{ email: { email: b } }] })),
    access(all => all.shift()), access(all => all.pop()), signIn(undefined, "0".repeat(32)),
  ], [
    { unkept: 'its Access policy "operators" has rules other than emails and this account\'s members', members: false },
    { unkept: 'its Access policy "operators" has rules other than emails and this account\'s members', members: false },
    { unkept: 'its Access policy "contractors" has rules other than emails and this account\'s members', members: false },
    { unkept: "its Access application lets no one sign in", members: false },
    { unkept: "its Access application has 0 policies for service tokens, not one", members: false },
    { unkept: "its Access application wasn't found", members: false },
  ]);
});

test("a host whose Worker is gone isn't a new one; a first setup that failed halfway is", async () => {
  const { live } = await setup(chosen);
  const gone = changed(live, host => { delete host.worker; });
  const stopped = await setup({}, gone);
  assert.notEqual(stopped.status, 0);
  assert.match(stopped.stderr, /Host effect-ci's Worker is gone, and its settings with it\. Nothing was changed\.\nWhat remains:\n {2}workflow effect-ci\n {2}Access application effect-ci-bypass\n {2}Access application effect-ci\n[^]*ci teardown --name effect-ci --yes\n {2}ci setup --name effect-ci\n/);
  const damaged = await setup({}, changed(live, host => { host.worker.bindings = host.worker.bindings.filter((binding: { name: string }) => binding.name !== "EFFECT_CI_HOST_NAME"); }));
  assert.match(damaged.stderr, /Worker effect-ci has lost the settings that say it is an Effect CI host\. Nothing was changed\./);
  // The Access application comes before the Worker, the rest after it.
  const halfway = await setup({}, changed(gone, host => { delete host.versions; host.applications.shift(); }));
  assert.deepEqual([halfway.status, halfway.settings.operators], [0, [a, b]], halfway.stderr);
  assert.equal(budget(halfway), 10, "a new host's budget, like any other");
});

const budget = (host: { settings: Record<string, any> }) => host.settings.EFFECT_CI_FIRST_BUDGET && JSON.parse(host.settings.EFFECT_CI_FIRST_BUDGET).dollars;

test("a new host has a budget from its first deploy, so an interrupted setup or a later one never loses it", async () => {
  const first = await setup({});
  // The second setup finds the Worker the first left, whatever stopped it after that.
  assert.deepEqual([budget(first), budget(await setup({}, first.live))], [10, 10], first.stderr);
  // Someone's own choice is in the first deploy too.
  for (const [asked, dollars] of [["off", "off"], ["75", 75]] as const) {
    const chosen = await setup({ SETUP_BUDGET: asked });
    assert.deepEqual([budget(chosen), budget(await setup({}, chosen.live))], [dollars, dollars]);
  }
  // A host from before budgets gets none, whatever this shell holds.
  const before = changed(first.live, host => { host.worker.bindings = host.worker.bindings.filter((binding: { name: string }) => binding.name !== "EFFECT_CI_FIRST_BUDGET"); });
  assert.equal(budget(await setup({ SETUP_BUDGET: "75", EFFECT_CI_FIRST_BUDGET: '{"dollars":1,"day":1}' }, before)), undefined);
});
