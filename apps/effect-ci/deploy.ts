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
const { values } = parseArgs({ options: { email: { type: "string", multiple: true }, "skip-deploy": { type: "boolean" } } });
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

console.log(`
Effect CI host ${name} is deployed at ${url}
Protected by Cloudflare Access app ${accessApp.id} (${organization.auth_domain}); allowed: ${emails.join(", ")}, service token ${tokenName}.

People:  npm install --global effect-ci
         effect-ci login ${url}
         effect-ci push        # in your app
Agents:  effect-ci --env-file ${credentials} push
`);
