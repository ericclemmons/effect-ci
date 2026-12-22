// One setup of a host against a fake Cloudflare: prints what it would deploy (`settings`), and the host
// that leaves behind (`live`), which the next setup is given on stdin. Nothing is planned or applied.
import { hostStack, prepareDeployment } from "../infrastructure.ts";
import * as Alchemist from "alchemy/Alchemist";
import { Stage } from "alchemy/Stage";
import * as Effect from "effect/Effect";
import * as Logger from "effect/Logger";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const input = readFileSync(0, "utf8");
const live = input ? JSON.parse(input) : undefined;
const directory = mkdtempSync(join(tmpdir(), "effect-ci-kept-"));
const account = `/client/v4/accounts/${"0".repeat(32)}`;
Object.assign(process.env, { ALCHEMY_DIR: directory, ALCHEMY_STATE_PASSPHRASE: "fixture-only", CLOUDFLARE_API_TOKEN: "fixture-only", CLOUDFLARE_ACCOUNT_ID: "0".repeat(32) });
const groups = ["API Tokens Write", "Workers Scripts Write", "Workers Containers Write", "Cloudchamber Write",
  "Access: Apps and Policies Write", "Access: Service Tokens Write", "Artifacts Write", "Secrets Store Write", "Workers R2 Storage Write", "Account Settings Read",
].map((name, index) => ({ id: String(index).padStart(32, "0"), name, scopes: ["com.cloudflare.api.user", "com.cloudflare.api.account"] }));
globalThis.fetch = async (input: string | URL | Request) => {
  const { hostname, pathname } = new URL(input instanceof Request ? input.url : input);
  if (hostname === "registry.npmjs.org") return Response.json({ name: "effect-ci", version: pathname.split("/").pop() });
  if (live === "unreadable" && pathname.startsWith(`${account}/workers`)) return new Response("{}", { status: 500 });
  if (process.env.SETUP_WEAK_LOGIN && pathname === `${account}/tokens`) return new Response("{}", { status: 403 });
  const result = ({
    "/client/v4/user": { id: "1".repeat(32), email: "login@example.invalid" }, "/client/v4/user/tokens": [], [`${account}/tokens`]: [],
    "/client/v4/user/tokens/permission_groups": groups, [`${account}/tokens/permission_groups`]: groups, [`${account}/r2/buckets`]: { buckets: [] },
    ...(live ? { [`${account}/workers/scripts/effect-ci/settings`]: live.worker, [`${account}/workflows/effect-ci/versions`]: live.versions, [`${account}/access/apps`]: live.applications,
      [`${account}/workers/scripts/effect-ci/deployments`]: { deployments: [{ versions: [{ version_id: "live", percentage: 100 }] }] },
      [`${account}/workers/scripts/effect-ci/versions/live`]: { resources: { script_runtime: { containers: live.containers } } } } : {}),
  } as Record<string, unknown>)[pathname];
  return result ? Response.json({ success: true, errors: [], messages: [], result }) : Response.json({ success: false, errors: [{ code: 10007, message: "not found" }] }, { status: 404 });
};
const app = fileURLToPath(new URL("..", import.meta.url));
// `SETUP_PROJECT`: the repository setup runs in.
if (process.env.SETUP_PROJECT) process.chdir(process.env.SETUP_PROJECT);
// `SETUP_VERSION`: a packaged CLI of that version (`ci setup`). Without it, this checkout (`deploy host`).
const { SETUP_VERSION } = process.env;
const source = SETUP_VERSION ? { kind: "prebuilt", template: app, cliVersion: SETUP_VERSION } as const : { kind: "source", app } as const;
try {
  await prepareDeployment({ host: true, source,
    budget: process.env.SETUP_BUDGET === "off" ? "off" : Number(process.env.SETUP_BUDGET) || undefined });
  // `SETUP_RUNS=1`: one is in progress.
  process.env.EFFECT_CI_RUNS_IN_PROGRESS = process.env.SETUP_RUNS ?? "0";
  const stack = await Effect.runPromise(hostStack(source).pipe(
    Effect.provideService(Stage, "fixture"), Effect.provide(Alchemist.layer()), Effect.provideService(Logger.LogToStderr, true), Effect.scoped));
  const resources = stack.resources as Record<string, any>;
  const { env } = resources.Host.Props, secrets = Object.keys(resources.RunSecrets?.Props.secrets ?? {}).sort();
  const policies = resources.Access.Props.policies, concurrency = resources.Run.Props.concurrency;
  const plain = Object.entries(env).filter((entry): entry is [string, string] => typeof entry[1] === "string" && /^EFFECT_CI_/.test(entry[0]));
  // As a deploy leaves them: a Dockerfile's image under a new digest, one named by digest unchanged.
  const images = Object.fromEntries(Object.entries(resources).filter(([id]) => id.startsWith("image-")).map(([id, { Props }]) =>
    [id, Props.image ?? `registry.cloudflare.com/${"0".repeat(32)}/effectci-${id}-effect-ci-abcdefgh@sha256:${createHash("sha256").update(`${env.EFFECT_CI_IMAGES} ${id}`).digest("hex")}`]));
  console.log(JSON.stringify({
    images, built: Object.keys(images).filter(id => resources[id].Props.dockerfile).sort(),
    settings: { ...Object.fromEntries(plain), maxRuns: concurrency.limit, secrets, operators: policies[0].include.map((rule: any) => rule.email?.email ?? (rule.cloudflareAccountMember.accountId === "0".repeat(32) ? "members" : "others")),
      image: resources.workspace.Props.image ?? "default", tokens: Object.keys(resources).filter(id => /^(TokenIssuer|DeployToken|ContainersToken)$/.test(id)).sort() },
    live: {
      containers: [{ class_name: "WorkspaceContainer", images }],
      worker: { bindings: [...plain.map(([name, text]) => ({ name, type: "plain_text", text })), { name: "EFFECT_CI_ACCESS_AUD", type: "plain_text", text: "audience" },
        // Cloudflare keeps the secrets a later upload leaves out, but Alchemy deletes the issuer it no longer binds.
        ...["CLOUDFLARE_TOKEN_ISSUER", "CLOUDFLARE_CONTAINERS_TOKEN"].filter(name => name in env).map(name => ({ name, type: "secret_text" })),
        ...[...new Set([...secrets, ...(live?.worker?.bindings ?? []).map((binding: any) => binding.name).filter((name: string) => name.startsWith("EFFECT_CI_SECRET_"))])].map(name => ({ name, type: "secret_text" }))] },
      versions: [{ concurrency }],
      applications: [{ name: "effect-ci-bypass", policies: [] }, { name: "effect-ci", aud: "audience", policies }],
    },
  }));
} finally {
  rmSync(directory, { recursive: true, force: true });
}
