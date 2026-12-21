// Least privilege on the host: a command gets only the operator secrets it is granted (the ones
// its check's steps declare). An install, a plan, or another check's command gets none, and no
// deploy token is minted for it. The end-to-end half is in self-host-profile.test.ts.
import assert from "node:assert/strict";
import test from "node:test";
import { grantedSecrets, grantsDeployToken } from "./secret-grants.ts";

const secrets = { NPM_TOKEN: "npm-canary", SLACK_TOKEN: "slack-canary", CLOUDFLARE_API_TOKEN: "cf-canary" };

test("a command gets only the secrets it is granted, each one allowed for CI.env", () => {
  assert.deepEqual(grantedSecrets(secrets, []), {});
  assert.deepEqual(grantedSecrets(secrets, ["NPM_TOKEN"]), { NPM_TOKEN: "npm-canary", EFFECT_CI_ENV: "NPM_TOKEN" });
  assert.deepEqual(grantedSecrets(secrets, ["CLOUDFLARE_API_TOKEN", "NPM_TOKEN", "UNSET"]),
    { CLOUDFLARE_API_TOKEN: "cf-canary", NPM_TOKEN: "npm-canary", EFFECT_CI_ENV: "CLOUDFLARE_API_TOKEN,NPM_TOKEN" });
});

test("the host mints a deploy token only for a command granted it", () => {
  assert.equal(grantsDeployToken([]), false);
  assert.equal(grantsDeployToken(["NPM_TOKEN"]), false);
  assert.equal(grantsDeployToken(["CLOUDFLARE_API_TOKEN"]), true);
});
