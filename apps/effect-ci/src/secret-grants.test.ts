// Least privilege on the host: a command gets only the operator secrets it is granted (the ones
// its check's steps declare). An install, a plan, or another check's command gets none, and no
// deploy token is minted for it. The end-to-end half is in self-host-profile.test.ts.
import assert from "node:assert/strict";
import test from "node:test";
import { grantedSecrets, grantsDeployToken, needsLanded, runSecrets } from "./secret-grants.ts";

const secrets = { NPM_TOKEN: "npm-canary", SLACK_TOKEN: "slack-canary", CLOUDFLARE_API_TOKEN: "cf-canary" };

const none = () => false;

test("a command gets only the secrets it is granted, each one allowed for CI.env", () => {
  assert.deepEqual(grantedSecrets(secrets, [], none), {});
  assert.deepEqual(grantedSecrets(secrets, ["NPM_TOKEN"], none), { NPM_TOKEN: "npm-canary", EFFECT_CI_ENV: "NPM_TOKEN" });
  assert.deepEqual(grantedSecrets(secrets, ["CLOUDFLARE_API_TOKEN", "NPM_TOKEN", "OTHER"], none),
    { CLOUDFLARE_API_TOKEN: "cf-canary", NPM_TOKEN: "npm-canary", EFFECT_CI_ENV: "CLOUDFLARE_API_TOKEN,NPM_TOKEN", EFFECT_CI_ENV_UNSET: "OTHER" });
});

test("the host mints a deploy token only for a command granted it", () => {
  assert.equal(grantsDeployToken([]), false);
  assert.equal(grantsDeployToken(["NPM_TOKEN"]), false);
  assert.equal(grantsDeployToken(["CLOUDFLARE_API_TOKEN"]), true);
});

test("the host's own deploy credentials (HOST_*) reach only a run of a commit the host landed", () => {
  const secrets = { HOST_DEPLOY_TOKEN: "deploy", NTFY_TOPIC: "topic" };
  assert.deepEqual(grantedSecrets(runSecrets(secrets, false), ["HOST_DEPLOY_TOKEN", "NTFY_TOPIC", "HOST_OTHER"], name => name in secrets),
    { NTFY_TOPIC: "topic", EFFECT_CI_ENV: "NTFY_TOPIC", EFFECT_CI_ENV_WITHHELD: "HOST_DEPLOY_TOKEN", EFFECT_CI_ENV_UNSET: "HOST_OTHER" });
  assert.deepEqual(grantedSecrets(runSecrets(secrets, true), ["HOST_DEPLOY_TOKEN"], none),
    { HOST_DEPLOY_TOKEN: "deploy", EFFECT_CI_ENV: "HOST_DEPLOY_TOKEN" });
  assert.equal(needsLanded(["NTFY_TOPIC"]), false);
  assert.equal(needsLanded(["HOST_NAME"]), true);
  assert.equal(needsLanded(["CLOUDFLARE_API_TOKEN"]), true);
});
