// Deploy (or update) a standalone Effect CI host and lock it behind Cloudflare Access.
//
//   cf auth login
//   node deploy.ts [--email you@example.com]...
//
// Idempotent. Each step is a plain `cf` command, echoed before it runs:
//   1. cf deploy                                   (Worker, Workflows, container image)
//   2. cf zero-trust access service-tokens create  (once; secret saved to a private file)
//   3. cf zero-trust access applications create|update  (worker destination: every hostname)
//   4. cf workers secrets update EFFECT_CI_ACCESS_AUD   (the Worker only trusts this app)
//   5. cf workers secrets update EFFECT_CI_RECEIPT_KEY  (once: the key that signs check receipts)
//   6. cf workers secrets update EFFECT_CI_RECEIPT_IDENTITIES  (who may submit check evidence)
//   7. --deploy-credentials: cf user tokens create|roll  (with the `effect-ci-tokens`
//      cf profile) + cf workers secrets update CLOUDFLARE_TOKEN_ISSUER. Runs on
//      main then get a 30-minute Workers Scripts Write token for `cf deploy`.
//      Token values are never printed.
// The Worker refuses every request that Access did not authenticate.
import { execFileSync, spawn } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { hostProfile } from "./host-profile.ts";

const app = fileURLToPath(new URL(".", import.meta.url));
const { values } = parseArgs({ options: {
  email: { type: "string", multiple: true }, "skip-deploy": { type: "boolean" }, "deploy-credentials": { type: "boolean" },
} });
const profile = hostProfile({ ...process.env, EFFECT_CI_PROFILE: process.env.EFFECT_CI_PROFILE || "standalone" });
if (profile.profile !== "standalone") throw Error("deploy.ts deploys the standalone host. Use `pnpm run deploy:demo` for the demo host.");
const { name } = profile;

const show = (args: ReadonlyArray<string>) =>
  console.log(`\n$ cf ${args.map(arg => /^[\w@.:/=-]+$/.test(arg) ? arg : `'${arg.length > 120 ? arg.slice(0, 117) + "…" : arg}'`).join(" ")}`);
/** JSON-returning cf command. Never echo secret-bearing output. */
const cf = <T>(args: ReadonlyArray<string>, options: { quiet?: boolean } = {}): T => {
  if (!options.quiet) show(args);
  const output = execFileSync("cf", args, { cwd: app, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 16 * 1024 * 1024 });
  return (output.trim() ? JSON.parse(output) : undefined) as T;
};

// 0. Who and where.
const whoami = cf<{ authenticated: boolean; email?: string; accounts?: ReadonlyArray<{ id: string; name: string }> }>(["auth", "whoami"], { quiet: true });
if (!whoami.authenticated) throw Error("Run `cf auth login` first.");
const accounts = whoami.accounts ?? [];
const accountId = process.env.CLOUDFLARE_ACCOUNT_ID ?? (accounts.length === 1 ? accounts[0]!.id : undefined);
if (!accountId) throw Error(`Several accounts are available. Set CLOUDFLARE_ACCOUNT_ID to one of: ${accounts.map(a => `${a.id} (${a.name})`).join(", ")}`);
process.env.CLOUDFLARE_ACCOUNT_ID = accountId;
const emails = values.email?.length ? values.email : whoami.email ? [whoami.email] : [];
if (!emails.length) throw Error("Pass --email <address> for the people allowed to use this host.");
let organization: { auth_domain?: string } | undefined;
try { organization = cf(["zero-trust", "organization", "get"], { quiet: true }); } catch { organization = undefined; }
if (!organization?.auth_domain)
  throw Error("Cloudflare Access needs a Zero Trust organization. Create one (free) at https://one.dash.cloudflare.com, then rerun.");

// Opt-in deploy credentials, created from a cf login that can manage API tokens.
// Check it before changing anything.
const tokenProfile = process.env.EFFECT_CI_TOKEN_PROFILE || "effect-ci-tokens";
const authorize = `cf auth create ${tokenProfile} --scopes user-api-tokens.write user:read account:read`;
type PermissionGroup = { id: string; name: string; scopes?: ReadonlyArray<string> };
let deployGroups: { issuer: PermissionGroup; workers: PermissionGroup } | undefined;
if (values["deploy-credentials"]) {
  const profiles = cf<ReadonlyArray<{ name: string }>>(["auth", "list"], { quiet: true });
  if (!profiles.some(entry => entry.name === tokenProfile))
    throw Error(`--deploy-credentials creates API tokens with the cf profile ${tokenProfile}. Authorize it once (opens the browser), then rerun:\n  ${authorize}`);
  const group = (name: string, scope: string) => {
    let groups: ReadonlyArray<PermissionGroup>;
    try { groups = cf(["--profile", tokenProfile, "user", "tokens", "permission-groups", "list", "--name", encodeURIComponent(name)], { quiet: true }); }
    catch { throw Error(`The cf profile ${tokenProfile} cannot manage API tokens. Authorize it again, then rerun:\n  cf auth logout --profile ${tokenProfile}; ${authorize}`); }
    const found = groups.find(entry => entry.name === name && (entry.scopes ?? [scope]).includes(scope));
    if (!found) throw Error(`Permission group ${name} not found`);
    return found;
  };
  deployGroups = { issuer: group("API Tokens Write", "com.cloudflare.api.user"), workers: group("Workers Scripts Write", "com.cloudflare.api.account") };
}

// 1. Deploy: Worker, Workflows (with the Artifacts push subscription) and the workspace image.
const configDirectory = join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "effect-ci");
const credentials = join(configDirectory, `${name}.env`);
let url = existsSync(credentials) ? parseEnv(readFileSync(credentials, "utf8")).EFFECT_CI_REMOTE_URL : undefined;
if (!values["skip-deploy"]) {
  show(["deploy"]);
  const output = await new Promise<string>((resolve, reject) => {
    let text = "";
    const child = spawn("cf", ["deploy"], { cwd: app, stdio: ["inherit", "pipe", "pipe"], env: { ...process.env, EFFECT_CI_PROFILE: "standalone" } });
    child.stdout.on("data", chunk => { text += chunk; process.stdout.write(chunk); });
    child.stderr.on("data", chunk => { text += chunk; process.stderr.write(chunk); });
    child.on("error", reject).on("close", code => code === 0 ? resolve(text) : reject(Error(`cf deploy exited with ${code}`)));
  });
  url = output.match(new RegExp(`https://${name}\\.[a-z0-9-]+\\.workers\\.dev`))?.[0] ?? url;
}
if (!url) throw Error("Could not find the Worker's workers.dev URL in the cf deploy output");
const worker = cf<{ id: string; name: string }>(["workers", "get", name]);

// 2. A service token for agents and CI. Its secret is shown once; keep it in a private file.
const tokenName = `${name}-agents`;
type ServiceToken = { id: string; name: string; client_id: string; client_secret?: string };
let token = cf<ReadonlyArray<ServiceToken>>(["zero-trust", "access", "service-tokens", "list", "--name", tokenName])
  .find(entry => entry.name === tokenName);
if (!token) {
  token = cf<ServiceToken>(["zero-trust", "access", "service-tokens", "create", "--name", tokenName, "--duration", "8760h"]);
  mkdirSync(configDirectory, { recursive: true, mode: 0o700 });
  writeFileSync(credentials, [
    `# Effect CI host ${name}: Access service token ${tokenName} (${token.id}). Keep this file private.`,
    `EFFECT_CI_REMOTE_URL=${url}`,
    `CF_ACCESS_CLIENT_ID=${token.client_id}`,
    `CF_ACCESS_CLIENT_SECRET=${token.client_secret}`,
    "",
  ].join("\n"), { mode: 0o600 });
  chmodSync(credentials, 0o600);
  console.log(`Saved the service token's client ID and secret to ${credentials} (mode 600).`);
} else if (!existsSync(credentials)) {
  console.warn(`Service token ${tokenName} exists, but ${credentials} does not. Its secret cannot be shown again: rotate it with\n` +
    `  cf zero-trust access service-tokens rotate ${token.id}\nand save the new client secret yourself.`);
}

// 3. One Access app covering every hostname of the Worker (workers.dev, routes, previews).
const body = {
  type: "self_hosted",
  name,
  destinations: [{ type: "worker", worker_id: worker.id }],
  session_duration: "24h",
  app_launcher_visible: false,
  policies: [
    { name: "operators", decision: "allow", include: emails.map(email => ({ email: { email } })) },
    { name: "agents", decision: "non_identity", include: [{ service_token: { token_id: token.id } }] },
  ],
};
type AccessApp = { id: string; aud: string; name: string };
const existing = cf<ReadonlyArray<AccessApp>>(["zero-trust", "access", "applications", "list", "--name", name, "--exact"])
  .find(entry => entry.name === name);
const accessApp = existing
  ? cf<AccessApp>(["zero-trust", "access", "applications", "update", existing.id, "--body", JSON.stringify(body)])
  : cf<AccessApp>(["zero-trust", "access", "applications", "create", "--body", JSON.stringify(body)]);

// 4. Pin the app: the Worker then trusts only this application's AUD.
cf(["workers", "secrets", "update", "EFFECT_CI_ACCESS_AUD", "--worker", name, "--type", "secret_text", "--text", accessApp.aud]);

// 5. The receipt key: the host signs receipts for checks agents ran, and reuses a
// check only for receipts it signed. Generated here once, never printed or saved
// locally; it exists only as this Worker's secret. Rotating it voids old receipts.
const secrets = cf<ReadonlyArray<{ name: string }>>(["workers", "secrets", "list", "--worker", name]);
if (!secrets.some(secret => secret.name === "EFFECT_CI_RECEIPT_KEY")) {
  const key = JSON.stringify(generateKeyPairSync("ed25519").privateKey.export({ format: "jwk" }));
  show(["workers", "secrets", "update", "EFFECT_CI_RECEIPT_KEY", "--worker", name, "--type", "secret_text", "--text", "<generated Ed25519 JWK>"]);
  cf(["workers", "secrets", "update", "EFFECT_CI_RECEIPT_KEY", "--worker", name, "--type", "secret_text", "--text", key], { quiet: true });
}

// 6. Whose passes the host vouches for: the operators and the agent service token,
// unless EFFECT_CI_RECEIPT_IDENTITIES lists others. Anyone else Access admits (a
// broader policy later) can still run CI, but their checks always run on the host.
const receiptIdentities = process.env.EFFECT_CI_RECEIPT_IDENTITIES ??
  [...emails, `service-token:${token.client_id}`].join(",");
cf(["workers", "secrets", "update", "EFFECT_CI_RECEIPT_IDENTITIES", "--worker", name, "--type", "secret_text", "--text", receiptIdentities]);


// 7. Optional: deploy credentials. Prefer an issuer, so each main run gets its
// own short-lived token. If the issuer cannot be created, fall back to one
// long-lived Workers Scripts Write token. Rerunning rolls (rotates) either.
type UserToken = { id: string; name: string; value?: string };
let deployMode: "issuer" | "token" | undefined;
if (deployGroups) {
  const user = cf<{ id: string }>(["user", "get"], { quiet: true });
  const tokens = cf<ReadonlyArray<UserToken>>(["--profile", tokenProfile, "user", "tokens", "list"]);
  /** Create a user token by name, or roll the existing one. Returns only its value. */
  const ensure = (tokenName: string, policies: unknown): string => {
    const existing = tokens.find(entry => entry.name === tokenName);
    show(["--profile", tokenProfile, "user", "tokens", ...(existing ? ["roll", existing.id, "--force"] : ["create", "--name", tokenName])]);
    const result = existing
      // Non-interactive `roll` aborts at its confirmation prompt without --force.
      ? cf<string | { value?: string }>(["--profile", tokenProfile, "user", "tokens", "roll", existing.id, "--force"], { quiet: true })
      : cf<UserToken>(["--profile", tokenProfile, "user", "tokens", "create", "--name", tokenName, "--policies", JSON.stringify(policies)], { quiet: true });
    const value = typeof result === "string" ? result : result?.value;
    if (!value || /[\r\n]/.test(value)) throw Error(`No value for token ${tokenName}`);
    return value;
  };
  const secret = (key: string, value: string) => {
    show(["workers", "secrets", "update", key, "--worker", name, "--type", "secret_text", "--text", `<${key}>`]);
    cf(["workers", "secrets", "update", key, "--worker", name, "--type", "secret_text", "--text", value], { quiet: true });
  };
  const remove = (key: string) => { try { cf(["workers", "secrets", "delete", key, "--worker", name, "--force"], { quiet: true }); } catch { /* absent */ } };
  /** Delete the other mode's user token, so switching modes leaves no live credential behind. */
  const revoke = (tokenName: string) => {
    for (const entry of tokens.filter(entry => entry.name === tokenName)) {
      show(["--profile", tokenProfile, "user", "tokens", "delete", entry.id, "--force"]);
      try { execFileSync("cf", ["--profile", tokenProfile, "user", "tokens", "delete", entry.id, "--force"], { cwd: app, stdio: "ignore" }); }
      catch { console.warn(`Could not delete user token ${tokenName} (${entry.id}). Delete it yourself.`); }
    }
  };
  let issuerValue: string | undefined;
  try {
    issuerValue = ensure(`effect-ci ${name} issuer`, [{ effect: "allow", permission_groups: [{ id: deployGroups.issuer.id }],
      resources: { [`com.cloudflare.api.user.${user.id}`]: "*" } }]);
  } catch (error) {
    console.warn(`Could not create a token issuer (${(error as Error).message.split("\n")[0]}). Falling back to one long-lived Workers Scripts Write token.`);
  }
  if (issuerValue) {
    secret("CLOUDFLARE_TOKEN_ISSUER", issuerValue);
    remove("CLOUDFLARE_DEPLOY_TOKEN");
    revoke(`effect-ci ${name} deploy`);
    deployMode = "issuer";
  } else {
    secret("CLOUDFLARE_DEPLOY_TOKEN", ensure(`effect-ci ${name} deploy`, [{ effect: "allow", permission_groups: [{ id: deployGroups.workers.id }],
      resources: { [`com.cloudflare.api.account.${accountId}`]: "*" } }]));
    remove("CLOUDFLARE_TOKEN_ISSUER");
    revoke(`effect-ci ${name} issuer`);
    deployMode = "token";
  }
}

console.log(`
Effect CI host ${name} is deployed at ${url}
Protected by Cloudflare Access app ${accessApp.id} (${organization.auth_domain}); allowed: ${emails.join(", ")}, service token ${tokenName}.

People:  npm install --global effect-ci
         effect-ci login ${url}
         effect-ci push        # in your app
Agents:  effect-ci --env-file ${credentials} push
${deployMode === "issuer" ? `Deploys: runs on ${profile.deployRefs} get their own 30-minute Workers Scripts Write token as CLOUDFLARE_API_TOKEN, revoked when the run ends.\n`
  : deployMode === "token" ? `Deploys: runs on ${profile.deployRefs} get the long-lived Workers Scripts Write token "effect-ci ${name} deploy" as CLOUDFLARE_API_TOKEN. Each deploy rolls it.\n` : ""}`);
