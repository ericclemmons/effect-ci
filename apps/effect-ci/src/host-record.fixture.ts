// The real `ci teardown` (destroyHost) or `ci setup` (deployHost) against two fake Cloudflare accounts, with a record made by
// hand. Prints what it said and what it changed. Every request is answered here; none reaches Cloudflare.
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import * as Alchemist from "alchemy/Alchemist";
import { State } from "alchemy/State/State";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { localState } from "alchemy/State/LocalState";
import { passphraseEncryption } from "alchemy/State/PassphraseEncryption";

const [one, two] = ["1".repeat(32), "2".repeat(32)] as const;
const input = JSON.parse(process.argv[2]!) as { op: "teardown" | "setup"; signedIn: 1 | 2; confirm?: boolean; worker?: 1 | 2; images?: 1 | 2;
  record?: "whole" | "without account"; store?: boolean };
const directory = mkdtempSync(join(tmpdir(), "effect-ci-record-"));
process.on("exit", () => rmSync(directory, { recursive: true, force: true }));
for (const key of Object.keys(process.env)) if (/^(EFFECT_CI|CLOUDFLARE|ALCHEMY|CF_|CI$|GITHUB)/.test(key)) delete process.env[key];
Object.assign(process.env, { HOME: directory, XDG_CONFIG_HOME: join(directory, "config"), CLOUDFLARE_API_TOKEN: "fixture-only", CLOUDFLARE_ACCOUNT_ID: input.signedIn === 1 ? one : two,
  ALCHEMY_DIR: join(directory, "alchemy"), ALCHEMY_STATE_PASSPHRASE: "fixture-only", ...(input.store ? { EFFECT_CI_STATE_STORE: "cloudflare" } : {}) });
mkdirSync(join(directory, "config/effect-ci"), { recursive: true });
writeFileSync(join(directory, "config/effect-ci/effect-ci.env"), "x=1\n");
// setup runs in a project's repository.
mkdirSync(join(directory, ".git"));
process.chdir(directory);

const app = "11111111-0000-4000-8000-000000000000", token = "22222222-0000-4000-8000-000000000000", owner = input.worker === 2 ? two : one;
const applications = input.worker || input.record ? [{ id: app, name: "effect-ci", aud: "audience", type: "self_hosted", policies: [
  { name: "operators", decision: "allow", include: [{ email: { email: "a@example.invalid" } }] }, { name: "agents", decision: "non_identity", include: [{ service_token: { token_id: token } }] }] }] : [];
const repositories = input.images ? [`${input.images === 1 ? one : two}/effect-ci-ci-images`] : [];
const changes: string[] = [];
let worker = input.worker !== undefined;
globalThis.fetch = (async (request: string | URL | Request, init?: RequestInit) => {
  const asked = new Request(request, init), url = new URL(asked.url), ok = (result: unknown) => Response.json({ success: true, errors: [], messages: [], result, result_info: { page: 1, per_page: 1000, count: 1, total_count: 1, total_pages: 1 } });
  const missing = () => Response.json({ success: false, errors: [{ code: url.pathname.includes("/access/") ? 11021 : 10007, message: "access.api.error.unknown_application" }] }, { status: 404 });
  const [, account, path = ""] = /^\/client\/v4\/accounts\/([12]+)(\/.*)?$/.exec(url.pathname) ?? [], write = asked.method !== "GET" && asked.method !== "HEAD";
  if (url.pathname.endsWith("/credentials")) return ok({ username: "u", password: "p" });
  if (write) changes.push(`${asked.method} ${url.pathname.replace("/client/v4/accounts/", "").replace(one, "one").replace(two, "two")}`);
  if (url.hostname === "registry.cloudflare.com") {
    if (url.pathname.endsWith("_catalog")) return Response.json({ repositories });
    if (url.pathname.endsWith("tags/list")) return Response.json({ tags: repositories.length ? ["t"] : [] });
    if (asked.method === "DELETE") repositories.length = 0;
    return new Response(null, { status: write ? 202 : 200, headers: { "docker-content-digest": `sha256:${"a".repeat(64)}` } });
  }
  if (url.pathname === "/client/v4/user") return ok({ id: "3".repeat(32), email: "a@example.invalid" });
  if (url.hostname !== "api.cloudflare.com" || !account) return missing();
  if (!path) return ok({ id: account, name: account === one ? "First" : "Second" });
  const mine = account === owner;
  if (path === "/access/apps") return ok(mine ? applications : []);
  if (path === `/access/apps/${app}`) {
    const found = mine ? applications[0] : undefined;
    if (asked.method === "DELETE" && found) applications.length = 0;
    return found ? ok(found) : missing();
  }
  if (mine && worker && path.startsWith("/workers/scripts/effect-ci")) {
    if (asked.method === "DELETE") { worker = false; return ok({ id: "effect-ci" }); }
    if (path.endsWith("/settings")) return ok({ bindings: Object.entries({ EFFECT_CI_HOST_NAME: "effect-ci", EFFECT_CI_ACCESS_AUD: "audience", EFFECT_CI_HOST_VERSION: "0.1.1" }).map(([name, text]) => ({ name, type: "plain_text", text })) });
  }
  if (["/workers/durable_objects/namespaces", "/containers/applications", "/containers/snapshots", "/access/service_tokens", "/tokens"].includes(path)) return ok([]);
  if (path === "/r2/buckets") return ok({ buckets: [] });
  return missing();
}) as typeof fetch;

if (input.record) {
  const accountId = input.record === "without account" ? undefined : one;
  const row = (logicalId: string, resourceType: string, props: object, attr: object) => ({ kind: "resource", resourceType, namespace: undefined, fqn: logicalId, logicalId, instanceId: "0".repeat(32), providerVersion: 0,
    status: "created", downstream: [], bindings: [], props, attr: { ...attr, ...(accountId ? { accountId } : {}) } });
  const rows = [row("Access", "Cloudflare.Access.Application", { name: "effect-ci" }, { applicationId: app, aud: "audience", name: "effect-ci", type: "self_hosted" }),
    row("Host", "Cloudflare.Worker", { name: "effect-ci" }, { workerName: "effect-ci" })];
  await Effect.runPromise(Effect.gen(function* () {
    const state = yield* Effect.flatten(State);
    yield* Effect.forEach(rows, value => state.set({ stack: "EffectCI", stage: "effect-ci", fqn: value.fqn, value: value as never }));
  }).pipe(Effect.provide(localState().pipe(Layer.provide(passphraseEncryption()), Layer.provideMerge(Alchemist.layer()))), Effect.scoped) as Effect.Effect<void>);
}
/** `SETUP_CODE`: a release's bundle of it (packages/effect-ci `test:setup`). */
const { deployHost, destroyHost } = await import(process.env.SETUP_CODE || "../infrastructure.ts") as typeof import("../infrastructure.ts");
const source = { kind: "prebuilt", template: fileURLToPath(new URL("..", import.meta.url)), cliVersion: "99.0.0" } as const;
const result = await (input.op === "teardown" ? destroyHost(source, { confirm: input.confirm ?? true }) : deployHost(source, { plan: false }))
  .then(done => ({ done, error: undefined }), error => ({ done: undefined, error: String((error as Error).message ?? error) }));
console.log(`\n${JSON.stringify({ ...result, changes, envFile: readdirSync(join(directory, "config/effect-ci")).includes("effect-ci.env") })}`);
process.exit(0);
