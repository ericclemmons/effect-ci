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
const [a, b] = ["a@example.invalid", "b@example.invalid"];

test("a host set up when only main could deploy lets each repository's default branch deploy after an update; a ref someone chose stays", async () => {
  const old = await setup({ EFFECT_CI_DEPLOY_REFS: "refs/heads/main" });
  assert.equal(old.settings.EFFECT_CI_DEPLOY_REFS, "refs/heads/main");
  assert.equal((await setup({}, old.live)).settings.EFFECT_CI_DEPLOY_REFS, undefined);
  const own = await setup({ EFFECT_CI_DEPLOY_REFS: "refs/heads/none" });
  assert.equal((await setup({}, own.live)).settings.EFFECT_CI_DEPLOY_REFS, "refs/heads/none");
});

test("setup writes none of a project's secrets, and refuses one in its environment before it changes anything", async () => {
  const first = await setup({ ...chosen, EFFECT_CI_OUTBOUND_CREDENTIAL: "x" });
  const again = await setup({ EFFECT_CI_OUTBOUND_CREDENTIAL: "new" }, first.live);
  assert.equal(again.status, 0, again.stderr);
  // It writes only this one; Cloudflare keeps the others (packages/alchemy-cloudflare/src/providers.test.ts).
  assert.deepEqual(again.settings, { ...first.settings, secrets: ["EFFECT_CI_OUTBOUND_CREDENTIAL"] });
  const refused = await setup({ EFFECT_CI_SECRET_API_TOKEN: "canary" });
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /Setup takes no secrets, so nothing was changed\. Take EFFECT_CI_SECRET_API_TOKEN out of the environment, and once the host is up:\n {2}ci secrets set <name> --host/);
  assert.doesNotMatch(refused.stderr, /canary/);
});

test("a host that deploys itself keeps its settings, from its own deploy and from a setup on any computer, until --no-deploy-from-main", async () => {
  const first = await setup({ ...chosen, EFFECT_CI_SELF_DEPLOY: "1", EFFECT_CI_STATE_STORE: "cloudflare" });
  assert.equal(first.status, 0, first.stderr);
  assert.ok(first.settings.secrets.includes("EFFECT_CI_SECRET_HOST_DEPLOY_TOKEN"));
  // `deploy host` (.agents/ci.ts): what it sets, and nothing else.
  const landing = await setup({ CI: "true", EFFECT_CI_SELF_DEPLOY: "1", EFFECT_CI_STATE_STORE: "cloudflare", EFFECT_CI_TOKEN_ISSUER: "issuer",
    EFFECT_CI_OPERATOR_EMAILS: chosen.EFFECT_CI_OPERATOR_EMAILS, EFFECT_CI_WORKER_NAME: "effect-ci" }, first.live);
  assert.equal(landing.status, 0, landing.stderr);
  assert.deepEqual(landing.settings, first.settings);
  assert.deepEqual((await setup({}, first.live)).settings, first.settings);
  const off = await setup({ EFFECT_CI_DEPLOY_FROM_MAIN: "0" }, first.live);
  assert.deepEqual([off.settings.tokens, (await setup({}, off.live)).settings.tokens], [["ContainersToken"], ["ContainersToken"]], "and the next one doesn't bring its tokens back");
});

test("a new host lets in the account's members and whoever set it up; one whose first setup failed half way, whoever that let in", async () => {
  assert.deepEqual((await setup({})).settings.operators, ["members", "login@example.invalid"]);
  // The Access application comes before the Worker, the rest after it.
  const halfway = await setup({}, changed((await setup(chosen)).live, host => { delete host.worker; delete host.versions; host.applications.shift(); }));
  assert.deepEqual([halfway.status, halfway.settings.operators, budget(halfway)], [0, [a, b], 10], halfway.stderr);
});

test("a landing of an older commit stops too, and says how to go on", async () => {
  // `deploy host` deploys this checkout, whose version is lower than 99.0.0.
  const landing = { CI: "true", EFFECT_CI_SELF_DEPLOY: "1", EFFECT_CI_STATE_STORE: "cloudflare", EFFECT_CI_TOKEN_ISSUER: "issuer", EFFECT_CI_OPERATOR_EMAILS: a };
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

test("a host deployed from source is replaced only by a later release, and is never told to run its own number", async () => {
  assert.match(refusal("0.1.200-beta.2", "0.1.200-beta.1")!, /npm i -g effect-ci@0\.1\.200-beta\.2 && ci setup/);
  const said = refusal("0.1.199+470d4fc7", "0.1.199")!;
  assert.match(said, /runs version 0\.1\.199 with later commits, up to 470d4fc7, and this CLI is the older 0\.1\.199\. Nothing was changed\.\n.*\n {2}npm i -g effect-ci && ci setup --name effect-ci    # needs a release after 0\.1\.199\n/);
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

test("a host that deploys itself says who was removed on Cloudflare, and stays out", async () => {
  const first = await setup({ ...chosen, EFFECT_CI_SELF_DEPLOY: "1", EFFECT_CI_STATE_STORE: "cloudflare" });
  const removed = changed(first.live, host => { host.applications[1].policies[0].include = [{ email: { email: a } }]; });
  // `deploy host` holds the list the host was last deployed with, which still names b.
  const landing = await setup({ CI: "true", EFFECT_CI_SELF_DEPLOY: "1", EFFECT_CI_STATE_STORE: "cloudflare", EFFECT_CI_TOKEN_ISSUER: "issuer",
    EFFECT_CI_OPERATOR_EMAILS: `${a},${b}`, EFFECT_CI_WORKER_NAME: "effect-ci" }, removed);
  assert.deepEqual(landing.settings.operators, [a], landing.stderr);
  assert.match(landing.stderr, /changed on Cloudflare, and stays that way: a@example\.invalid; not let back in: b@example\.invalid/);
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

test("a Worker that has lost the settings that say it is a host is left alone", async () => {
  const lost = changed((await setup({})).live, host => { host.worker.bindings = host.worker.bindings.filter((binding: { name: string }) => binding.name !== "EFFECT_CI_HOST_NAME"); });
  assert.match((await setup({}, lost)).stderr, /Worker effect-ci has lost the settings that say it is an Effect CI host\. Nothing was changed\./);
});

const budget = (host: { settings: Record<string, any> }) => host.settings.EFFECT_CI_FIRST_BUDGET && JSON.parse(host.settings.EFFECT_CI_FIRST_BUDGET).dollars;

