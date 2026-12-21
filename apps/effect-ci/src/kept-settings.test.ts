import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { refuseOlder } from "../live-settings.ts";

/** `ci setup` with these variables (its flags set the same ones) on the host an earlier one left. */
const setup = (env: Record<string, string>, live?: unknown) => {
  const { PATH, HOME } = process.env;
  const run = spawnSync(process.execPath, [fileURLToPath(new URL("./kept-settings.fixture.ts", import.meta.url))],
    { env: { PATH, HOME, ...env }, input: live === undefined ? "" : JSON.stringify(live), encoding: "utf8", timeout: 180_000 });
  return { ...run, ...(run.status === 0 ? JSON.parse(run.stdout.trim().split("\n").at(-1)!) as { settings: Record<string, any>; live: unknown } : { settings: {} as Record<string, any>, live: undefined }) };
};

const chosen = { EFFECT_CI_INSTANCE_TYPE: "standard-4", EFFECT_CI_MAX_RUNS: "5", EFFECT_CI_RUN_CONTAINERS: "7", EFFECT_CI_MAX_CONTAINERS: "40",
  EFFECT_CI_DEPLOY_REFS: "refs/heads/release", EFFECT_CI_PROJECT_ROOT: "examples/tutorial", EFFECT_CI_ARTIFACTS_NAMESPACE: "code", EFFECT_CI_OPERATOR_EMAILS: "a@example.invalid,b@example.invalid",
  EFFECT_CI_WORKSPACE_IMAGE: `registry.cloudflare.com/${"0".repeat(32)}/tools@sha256:${"a".repeat(64)}`, EFFECT_CI_DEPLOY_FROM_MAIN: "1" };

test("setup again with no flags changes no setting; a flag changes only its own", () => {
  const first = setup(chosen);
  assert.equal(first.status, 0, first.stderr);
  assert.deepEqual([first.settings.EFFECT_CI_INSTANCE_TYPE, first.settings.maxRuns, first.settings.EFFECT_CI_MAX_CONTAINERS, first.settings.tokens],
    ["standard-4", 5, "40", ["DeployToken", "TokenIssuer"]]);
  const again = setup({}, first.live);
  assert.equal(again.status, 0, again.stderr);
  assert.deepEqual(again.settings, first.settings);
  // And from there, once more: what it kept, it also wrote back.
  assert.deepEqual(setup({ EFFECT_CI_MAX_RUNS: "9" }, again.live).settings, { ...first.settings, maxRuns: 9 });
  const { EFFECT_CI_INSTANCE_TYPE: _, ...others } = first.settings;
  assert.deepEqual(setup({ EFFECT_CI_INSTANCE_TYPE: "default" }, first.live).settings, others);
});

test("a host that deploys itself keeps its settings, from its own deploy and from a setup on any computer", () => {
  const first = setup({ ...chosen, EFFECT_CI_SELF_DEPLOY: "1", EFFECT_CI_STATE_STORE: "cloudflare" });
  assert.equal(first.status, 0, first.stderr);
  assert.ok(first.settings.secrets.includes("EFFECT_CI_SECRET_HOST_DEPLOY_TOKEN"));
  // `deploy host` (.agents/ci.ts): what it sets, and nothing else.
  const landing = setup({ CI: "true", EFFECT_CI_SELF_DEPLOY: "1", EFFECT_CI_STATE_STORE: "cloudflare", EFFECT_CI_TOKEN_ISSUER: "issuer",
    EFFECT_CI_OPERATOR_EMAILS: chosen.EFFECT_CI_OPERATOR_EMAILS, EFFECT_CI_WORKER_NAME: "effect-ci" }, first.live);
  assert.equal(landing.status, 0, landing.stderr);
  assert.deepEqual(landing.settings, first.settings);
  assert.deepEqual(setup({}, first.live).settings, first.settings);
});

test("--no-deploy-from-main deletes the tokens, and the next setup doesn't bring them back", () => {
  const first = setup({ EFFECT_CI_DEPLOY_FROM_MAIN: "1", EFFECT_CI_SELF_DEPLOY: "1", EFFECT_CI_STATE_STORE: "cloudflare" });
  const off = setup({ EFFECT_CI_DEPLOY_FROM_MAIN: "0" }, first.live);
  assert.deepEqual(off.settings.tokens, ["ContainersToken"], off.stderr);
  assert.deepEqual(setup({}, off.live).settings.tokens, ["ContainersToken"]);
});

test("a new host gets the defaults; a host whose settings can't be read is left alone", () => {
  const fresh = setup({});
  assert.deepEqual([fresh.settings.maxRuns, fresh.settings.EFFECT_CI_MAX_CONTAINERS, fresh.settings.operators, fresh.settings.tokens], [20, "20", ["login@example.invalid"], ["ContainersToken"]], fresh.stderr);
  const unreadable = setup({}, "unreadable");
  assert.notEqual(unreadable.status, 0);
  assert.match(unreadable.stderr, /Could not read effect-ci's current settings, so nothing was changed/);
});

test("an older version never replaces a newer host, from setup or from a landing, unless told to", () => {
  const host = setup({ SETUP_VERSION: "0.1.200" });
  assert.equal(host.settings.EFFECT_CI_HOST_VERSION, "0.1.200", host.stderr);
  const older = setup({ SETUP_VERSION: "0.1.95" }, host.live);
  assert.notEqual(older.status, 0);
  assert.match(older.stderr, /Host effect-ci runs version 0\.1\.200, and this CLI is the older 0\.1\.95\. Nothing was changed\.\nRun this instead, with the same flags:\n {2}pnpx effect-ci@0\.1\.200 setup\nTo roll back on purpose, add --allow-older\./);
  assert.equal(setup({ SETUP_VERSION: "0.1.95", EFFECT_CI_ALLOW_OLDER: "1" }, host.live).settings.EFFECT_CI_HOST_VERSION, "0.1.95");

  const refused = (live: string, own: string) => { try { refuseOlder({}, "effect-ci", live, own, "prebuilt"); return false; } catch { return true; } };
  assert.deepEqual([["0.1.200", "0.1.200"], ["0.1.200", "0.1.201"], ["0.1.200", "0.2.0"], ["0.9.9", "0.10.0"]].map(([live, own]) => refused(live!, own!)), [false, false, false, false]);
  assert.deepEqual([["0.1.200", "0.1.199"], ["0.2.0", "0.1.200"], ["0.10.0", "0.9.9"], ["1.0.0", "0.9.9"]].map(([live, own]) => refused(live!, own!)), [true, true, true, true]);

  // `deploy host` deploys this checkout, whose version is lower than 99.0.0.
  const landing = { CI: "true", EFFECT_CI_SELF_DEPLOY: "1", EFFECT_CI_STATE_STORE: "cloudflare", EFFECT_CI_TOKEN_ISSUER: "issuer", EFFECT_CI_OPERATOR_EMAILS: "a@example.invalid" };
  const newer = setup({ SETUP_VERSION: "99.0.0" });
  const behind = setup(landing, newer.live);
  assert.notEqual(behind.status, 0);
  assert.match(behind.stderr, /runs version 99\.0\.0, and this commit is the older [\d.]+\. Nothing was changed\.\nDeploy a commit that has 99\.0\.0 or later, or run:\n {2}pnpx effect-ci@99\.0\.0 setup\n/);
  assert.equal(setup({ ...landing, EFFECT_CI_ALLOW_OLDER: "1" }, newer.live).status, 0);
});

test("a host that names only its CLI version, as one deployed before this did, is protected too", () => {
  const host = { ...(setup({ SETUP_VERSION: "0.1.200" }).live as any) };
  host.worker.bindings = host.worker.bindings.filter((binding: { name: string }) => binding.name !== "EFFECT_CI_HOST_VERSION");
  assert.match(setup({ SETUP_VERSION: "0.1.95" }, host).stderr, /runs version 0\.1\.200/);
});
