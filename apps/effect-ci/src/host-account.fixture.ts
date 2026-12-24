// One real `ci setup` (deployHost) or `ci teardown` (destroyHost) on a fake Cloudflare account that keeps what is written to it:
// the next command, in a process of its own, finds the account and this computer's record as the last one left them.
// argv: the folder both live in, and what to run. Prints what it said, what it changed and what the account then has.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

const directory = process.argv[2]!, saved = join(directory, "account.json");
const input = JSON.parse(process.argv[3]!) as { op: "setup" | "plan" | "teardown" | "list" | "ci"; name?: string; env?: Record<string, string>; theirs?: ReadonlyArray<"worker" | "bucket" | "another bucket" | "token" | "app" | "bypass" | "workflow" | "push" | "images" | "runs" | "earlier rule" | "cached" | "lost image" | "other">; stopAfter?: string; project?: import("../host-project.ts").HostProject; computer?: string; fail?: string;
  /** The project's files from now on, as its commit; how many runs are in progress, and the step that one waiting for approval did. */
  files?: Record<string, string>; running?: number | "unreadable"; waiting?: string;
  /** The projects that have pushed to the host. */
  on?: string[];
  /** With `op: "ci"`: the command as a person types it, in the project's repository `in`, made with this `origin` the first time. */
  args?: string[]; in?: string; origin?: string;
  /** Live sites in the account: `marked` by this host's runs (deployed-apps.ts), redeployed by hand after, with Durable Objects. */
  sites?: ReadonlyArray<{ name: string; marked?: boolean; byHand?: boolean; durableObjects?: number }>;
  /** Teardown's choice for them. */
  apps?: "delete" | "keep"; shown?: string[] };
const name = input.name ?? "shop", account = "0".repeat(32), A = `/client/v4/accounts/${account}`;
for (const key of Object.keys(process.env)) if (/^(EFFECT_CI|CLOUDFLARE|ALCHEMY|CF_|CI$|GITHUB)/.test(key)) delete process.env[key];
Object.assign(process.env, { HOME: directory, XDG_CONFIG_HOME: join(directory, `config${input.computer ?? ""}`), CLOUDFLARE_API_TOKEN: "fixture-only", CLOUDFLARE_ACCOUNT_ID: account, EFFECT_CI_WORKER_NAME: name, ...input.env });
const project = join(directory, "project"), template = join(directory, "template");
if (!existsSync(project)) {
  mkdirSync(project, { recursive: true }); mkdirSync(template);
  execFileSync("git", ["init", "-q", project]);
  writeFileSync(join(template, "index.js"), "export default { fetch() { return new Response() } }");
}
process.chdir(project);
if (input.files) {
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args]);
  git("rm", "-rqf", "--ignore-unmatch", ".");
  for (const [path, text] of Object.entries(input.files)) { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); }
  git("add", "-A"); git("commit", "-qm", "c", "--allow-empty");
}
// A docker that builds nothing: it says what it pushes, and what was in each build's context.
const bin = join(directory, "bin"), pushed = join(directory, "pushed"), contexts = join(directory, "contexts");
if (!existsSync(bin)) {
  mkdirSync(bin); writeFileSync(pushed, ""); writeFileSync(contexts, "");
  writeFileSync(join(bin, "docker"), `#!/bin/sh
case " $* " in
  *" push "*) for last; do :; done; echo "$last" >> '${pushed}';;
  *" build "*) found=$(cd "$4" && find . -type f | sort | tr '\\n' ' '); echo "$found" >> '${contexts}';;
esac
`, { mode: 0o755 });
}
process.env.PATH = `${bin}:${process.env.PATH}`;

// By API path; a list's items are also under their own path.
const kept: Record<string, any> = existsSync(saved) ? JSON.parse(readFileSync(saved, "utf8")) : {
  "/client/v4/user": { id: "1".repeat(32), email: "a@example.invalid" }, "/client/v4/user/tokens": [],
  ...Object.fromEntries(["/client/v4/user/tokens/permission_groups", `${A}/tokens/permission_groups`].map(path => [path, ["API Tokens Write", "Workers Containers Write", "Workers Scripts Write", "Cloudchamber Write",
    "Access: Apps and Policies Write", "Access: Service Tokens Write", "Artifacts Write", "Secrets Store Write", "Workers R2 Storage Write", "Account Settings Read"]
    .map((group, index) => ({ id: String(index).padStart(32, "0"), name: group, scopes: ["com.cloudflare.api.user", "com.cloudflare.api.account"] }))])),
  [`${A}/tokens`]: [], [`${A}/r2/buckets`]: { buckets: [] }, [`${A}/access/apps`]: [], [`${A}/access/service_tokens`]: [], [`${A}/access/organizations`]: { auth_domain: "t.cloudflareaccess.com", name: "t" },
  [`${A}/workers/durable_objects/namespaces`]: [], [`${A}/containers/applications`]: [], [`${A}/containers/snapshots`]: [], [`${A}/secrets_store/stores`]: [], [`${A}/workers/subdomain`]: { subdomain: "t" }, registry: {},
};
const listAt = (path: string): any[] | undefined => Array.isArray(kept[path]) ? kept[path] : path.endsWith("/r2/buckets") ? kept[path]?.buckets : undefined;
const add = (list: string, item: any, id = item.id) => { listAt(list)!.push(item); kept[`${list}/${id}`] = item; };
const drop = (bucket: string) => { for (const path of Object.keys(kept)) if (path === bucket || path.startsWith(`${bucket}/`)) delete kept[path]; const all = listAt(`${A}/r2/buckets`)!; all.splice(0, all.length, ...all.filter(each => !bucket.endsWith(`/${each.name}`))); };
let ids = Date.now() % 1e8;
const newId = () => `${String(++ids).padStart(8, "0")}-0000-4000-8000-000000000000`;
const theirs = {
  worker: () => { const at = `${A}/workers/scripts/${name}`; Object.assign(kept, { [`${at}/settings`]: { bindings: [{ name: "GREETING", type: "plain_text", text: "my own app" }], tags: [] }, [`${at}/script-settings`]: { tags: [] },
    [`${at}/subdomain`]: { enabled: true, previews_enabled: true }, [`${at}/versions`]: { items: [{ id: "v1", number: 1 }] }, [`${at}/deployments`]: { deployments: [] }, [`${at}/secrets`]: [] }); },
  bucket: () => add(`${A}/r2/buckets`, { name: `${name}-cache`, creation_date: "2020-01-01T00:00:00.000Z" }, `${name}-cache`),
  // The host's was deleted by hand, and its Worker still names it.
  "another bucket": () => { drop(`${A}/r2/buckets/${name}-cache`); theirs.bucket(); },
  token: () => add(`${A}/access/service_tokens`, { id: "77777777-0000-4000-8000-000000000000", name: `${name}-agents`, client_id: "theirs.access" }),
  // The rules setup writes: emails, and one service token.
  app: () => add(`${A}/access/apps`, { id: "88888888-0000-4000-8000-000000000000", name, aud: "theirs", type: "self_hosted", domain: "admin.example.invalid", policies: [
    { id: "p1", name: "operators", decision: "allow", include: [{ email: { email: "a@example.invalid" } }] }, { id: "p2", name: "agents", decision: "non_identity", include: [{ service_token: { token_id: "66666666-0000-4000-8000-000000000000" } }] }] }),
  workflow: () => { kept[`${A}/workflows/${name}`] = { id: "w", name, class_name: "Orders", script_name: "orders" }; },
  push: () => { kept[`${A}/workflows/${name}-push`] = { id: "w", name: `${name}-push`, class_name: "Orders", script_name: "orders" }; },
  bypass: () => add(`${A}/access/apps`, { id: "55555555-0000-4000-8000-000000000000", name: "Git", aud: "theirs", type: "self_hosted", domain: `${name}.t.workers.dev/git`, policies: [] }),
  images: () => { kept.registry[`${account}/${name}-ci-images`] = ["latest"]; },
  // What this host's runs leave behind.
  runs: () => { kept.registry[`${account}/${name}-ci-images`] = ["built"]; const [{ id }] = listAt(`${A}/containers/applications`)!; add(`${A}/containers/snapshots`, { id: newId(), application_id: id }); },
  // Its setup was from before the bucket's rule named the host.
  "earlier rule": () => { for (const rule of kept[`${A}/r2/buckets/${name}-cache/lifecycle`].rules) rule.id = "expire-1-day"; },
  // The host's checks filled its task cache.
  cached: () => { kept[`${A}/r2/buckets/${name}-cache/objects`] = [{ key: "ns/a" }, { key: "ns/b" }]; },
  // An earlier version of the host's Worker started Containers from the first: its record lost it. Nothing says whose the second is.
  "lost image": () => {
    const at = `${A}/workers/scripts/${name}/versions`, [lost, unclear] = ["0123456789ab", "ba9876543210"].map(content => `effectci-image-${content}-${name}-abcdefgh2345`);
    kept.registry[`${account}/${lost}`] = ["one", "two"]; kept.registry[`${account}/${unclear}`] = ["one"];
    kept[at].items.push({ id: "earlier", number: 1 });
    kept[`${at}/earlier`] = { id: "earlier", number: 1, resources: { script_runtime: { containers: [{ images: { image: `registry.cloudflare.com/${account}/${lost}@sha256:${"a".repeat(64)}` } }] } } };
  },
  // Names a host called this doesn't use, or an earlier host's that is in no state.
  other: () => { kept.registry[`${account}/effectci-workspace-${name}-abcdefgh2345`] = ["old"]; add(`${A}/containers/snapshots`, { id: newId(), application_id: "someone" }); add(`${A}/r2/buckets`, { name }, name); kept[`${A}/workers/scripts/${name}-front/settings`] = { bindings: [], tags: [] }; },
};
for (const thing of input.theirs ?? []) theirs[thing]();
for (const { name: site, marked, byHand, durableObjects = 0 } of input.sites ?? []) {
  const at = `${A}/workers/scripts/${site}`, made = newId(), last = byHand ? newId() : made, tags = marked ? [`effect-ci-host-${name}`, `effect-ci-deployment-${made}`] : [];
  Object.assign(kept, { [`${at}/settings`]: { bindings: [], tags }, [`${at}/script-settings`]: { tags },
    [`${at}/deployments`]: { deployments: [{ id: last, created_on: new Date().toISOString(), versions: [] }] } });
  for (let index = 0; index < durableObjects; index++) listAt(`${A}/workers/durable_objects/namespaces`)!.push({ id: `ns${newId()}`, name: `${site}_Room${index}`, script: site, class: `Room${index}` });
}
if (input.on) kept[`${A}/artifacts/namespaces/${name}/repos`] = input.on.map(name => ({ name }));

const changes: string[] = [];
const ok = (result: unknown) => Response.json({ success: true, errors: [], messages: [], result, result_info: { page: 1, per_page: 1000, count: 1, total_count: 1, total_pages: 1 } });
const script = (path: string, body: any): unknown => {
  const [, worker, rest] = /workers\/scripts\/([^/]+)(\/.*)?$/.exec(path) ?? [], at = `${A}/workers/scripts/${worker}`;
  if (!worker) return undefined;
  if (!rest || rest === "/versions") {
    const version = { id: newId(), number: 2 }, namespaces = listAt(`${A}/workers/durable_objects/namespaces`)!;
    for (const binding of body.bindings ?? []) if (binding.type === "durable_object_namespace" && !namespaces.some(each => each.script === worker && each.class === binding.class_name))
      namespaces.push({ id: `ns${newId()}`, name: `${worker}_${binding.class_name}`, script: worker, class: binding.class_name });
    const bindings = (body.bindings ?? []).filter((binding: any) => binding.type !== "inherit").map((binding: any) => binding.type === "durable_object_namespace"
      ? { ...binding, namespace_id: namespaces.find(each => each.script === worker && each.class === binding.class_name).id } : binding);
    Object.assign(kept, { [`${at}/script-settings`]: { tags: body.tags ?? [], logpush: false }, [`${at}/versions`]: { items: [version] }, [`${at}/deployments`]: { deployments: [{ id: newId(), versions: [{ version_id: version.id, percentage: 100 }] }] },
      [`${at}/settings`]: { bindings, tags: body.tags ?? [], compatibility_date: body.compatibility_date } });
    kept[`${at}/versions/${version.id}`] = { ...version, resources: { script_runtime: { containers: body.containers ?? [] } } };
    kept[`${at}/tag`] ??= newId();
    kept[`${at}/secrets`] ??= []; kept[`${at}/subdomain`] ??= { enabled: true, previews_enabled: true };
    return { ...version, id: worker, startup_time_ms: 1, deployment_id: "d", etag: "e", entry_point: "index.js", tags: body.tags };
  }
  if (rest === "/secrets") { if (!kept[`${at}/secrets`].some((secret: any) => secret.name === body.name)) kept[`${at}/secrets`].push({ name: body.name, type: "secret_text" }); return body; }
  if (["/subdomain", "/event-triggers", "/schedules"].includes(rest)) return kept[path] = body;
  return undefined;
};
const bodyOf = async (request: Request): Promise<any> => {
  const type = request.headers.get("content-type") ?? "";
  if (type.includes("json")) return request.json().catch(() => ({}));
  if (!type.includes("form")) return {};
  const form = await request.formData(), metadata = form.get("metadata") ?? form.get("settings");
  return metadata ? JSON.parse(typeof metadata === "string" ? metadata : await metadata.text()) : {};
};
const read = (path: string, status: string | null): Response => {
  if (path.startsWith(`${A}/triggers/`)) return ok({ triggers: Array.isArray(kept[path]) ? kept[path] : kept[path]?.triggers ?? [] });
  const [, namespace] = /containers\/applications\/(ns.+)$/.exec(path) ?? [], application = namespace && listAt(`${A}/containers/applications`)!.find(each => each.durable_objects?.namespace_id === namespace);
  if (application) return ok(application);
  if (path in kept) return ok(kept[path]);
  const [, bucket] = /^(.*\/r2\/buckets\/[^/]+)\//.exec(path) ?? [];
  if (bucket && bucket in kept) return ok({ domains: [], rules: [], enabled: false, domain: "x", bucketId: "b" });
  if (path === `${A}/workers/scripts`) return ok(Object.keys(kept).flatMap(key => /scripts\/([^/]+)\/settings$/.exec(key)?.[1] ?? []).map(id => ({ id, tag: kept[`${A}/workers/scripts/${id}/tag`] ?? "theirs", tags: kept[`${A}/workers/scripts/${id}/settings`].tags })));
  if (/\/(schedules|domains|routes|queues|consumers)$/.test(path)) return ok(path.endsWith("schedules") ? { schedules: [] } : []);
  const [, workflow] = /^(.*\/workflows\/[^/]+)\/versions$/.exec(path) ?? [];
  if (workflow && workflow in kept) return ok([{ id: "v", concurrency: kept[workflow].concurrency ?? { limit: 20 }, limits: kept[workflow].limits }]);
  if (/\/instances$/.test(path) && input.running !== "unreadable") return ok(Array.from({ length: status === "running" ? input.running ?? 0 : status === "waiting" && input.waiting ? 1 : 0 }, (_, id) => ({ id: `run-${id}` })));
  if (/\/instances\/run-0$/.test(path)) return ok({ steps: [{ name: input.waiting }] });
  const code = path.includes("/r2/") ? 10006 : path.includes("/workflows/") ? 10200 : path.includes("/tokens/") ? 1003 : path.includes("/access/apps") ? 11021 : path.includes("/service_tokens/") ? 12135 : path.includes("/containers/") ? 1609 : 10007;
  return Response.json({ success: false, errors: [{ code, message: path.includes("/access/apps") ? "access.api.error.unknown_application" : path.includes("/containers/") ? "Container application not found" : "not found" }] }, { status: 404 });
};
// Alchemy's State Store (`EFFECT_CI_STATE_STORE=cloudflare`): the Worker that setup uploads runs here, and keeps its state between commands.
const stateStoreAt = join(directory, "state-store.json"), secretsAt = `${A}/secrets_store/stores`;
let stateStore: Promise<any> | undefined;
const startStateStore = async () => {
  const { metadata, code } = JSON.parse(readFileSync(stateStoreAt, "utf8")), bindings: any[] = metadata.bindings, secrets = bindings.filter(each => each.type === "secrets_store_secret");
  const require = createRequire(import.meta.url), { Miniflare } = require(require.resolve("miniflare", { paths: [realpathSync(new URL("../node_modules/@cloudflare/vite-plugin", import.meta.url))] })), worker = new Miniflare({ resourcePersistencePath: join(directory, "state-store"), workers: [{ config: {
    name: "alchemy-state-store", compatibilityDate: metadata.compatibility_date, compatibilityFlags: metadata.compatibility_flags, manifest: { mainModule: metadata.main_module, modules: { [metadata.main_module]: { type: "esm", contents: code } } },
    env: { ...Object.fromEntries(bindings.filter(each => each.type === "plain_text").map(each => [each.name, { type: "text", value: each.text }])), ...Object.fromEntries(secrets.map(each => [each.name, { type: "secrets-store-secret", storeId: each.store_id, secretName: each.secret_name }])),
      Store: { type: "durable-object", worker: "alchemy-state-store", exportName: "Store" } },
    exports: { Store: { type: "durable-object", storage: "sqlite" } },
  } }] });
  for (const each of secrets) await (await worker.getSecretsStoreSecretAPI(each.name))().create(listAt(`${secretsAt}/${each.store_id}/secrets`)!.find(secret => secret.name === each.secret_name).value);
  return worker;
};
globalThis.fetch = (async (asked: string | URL | Request, init?: RequestInit) => {
  const request = new Request(asked, init), url = new URL(request.url), path = url.pathname.replaceAll("%2F", "/"), { method } = request;
  if (url.hostname === "registry.npmjs.org") return Response.json({ name: "effect-ci", version: "99.0.0" });
  if (path.endsWith("/credentials")) return ok({ username: "u", password: "p" });
  if (url.pathname === "/capabilities" && request.headers.has("cf-access-client-id")) return Response.json({});
  if (url.hostname.startsWith("alchemy-state-store.") && existsSync(stateStoreAt)) return (stateStore ??= startStateStore().catch(error => { writeFileSync(2, `the State Store does not start: ${error.stack}\n`); throw error; })).then(worker => worker.dispatchFetch(url, { method, headers: [...request.headers] as never, ...(request.body ? { body: request.body as never, duplex: "half" } : {}) })) as unknown as Response;
  if (url.hostname.endsWith(".workers.dev")) return new Response(null, { status: 302, headers: { location: "https://t.cloudflareaccess.com/cdn-cgi/access/login/x" } });
  if (url.hostname === "registry.cloudflare.com") {
    // Two images are pushed at once: the file is only read, or one that comes in between is lost.
    const refs = readFileSync(pushed, "utf8").split("\n").slice(0, -1), known = kept.pushes ?? 0;
    kept.pushes = refs.length;
    for (const ref of refs.slice(known)) { const [at, to] = ref.replace("registry.cloudflare.com/", "").split(/:(?=[^:]*$)/) as [string, string]; kept.registry[at] = [...new Set([...kept.registry[at] ?? [], to])]; }
    const [, repository = "", tag = ""] = /^\/v2\/(.+)\/(?:manifests|tags)\/(.+)$/.exec(path) ?? [];
    if (path.endsWith("_catalog")) return Response.json({ repositories: Object.keys(kept.registry) });
    if (path.endsWith("/tags/list")) return Response.json({ tags: kept.registry[repository] ?? [] });
    if (method === "DELETE") { changes.push(`DELETE image ${repository.slice(account.length + 1)}:${tag}`); kept.registry[repository] = kept.registry[repository].filter((each: string) => each !== tag); }
    if (method === "HEAD" && !tag.startsWith("sha256:") && !kept.registry[repository]?.includes(tag)) return new Response(null, { status: 404 });
    return new Response(null, { status: method === "DELETE" ? 202 : 200, headers: { "docker-content-digest": tag.startsWith("sha256:") ? tag : `sha256:${createHash("sha256").update(`${repository} ${tag}`).digest("hex")}` } });
  }
  if (url.hostname !== "api.cloudflare.com") throw new Error(`no network: ${url.hostname}`);
  if (path.endsWith("/containers/image-preparations")) return ok({ status: "ready" });
  if (method === "GET") return read(path, url.searchParams.get("status"));
  if (input.fail && new RegExp(`^(?:${input.fail})$`).test(`${method} ${path.replace(A, "")}`)) return method === "DELETE" && path.includes("/workers/scripts/")
    ? Response.json({ success: false, errors: [{ code: 10064, message: "another Worker still binds to it" }] }, { status: 400 }) : method === "DELETE"
    ? Response.json({ success: false, errors: [{ code: 10008, message: "The bucket you tried to delete is not empty" }] }, { status: 409 }) : Response.json({ success: false, errors: [{ code: 1000, message: "You need the Workers Paid plan" }] }, { status: 403 });
  const answer = await write(method, path, request);
  // Ctrl-C: Cloudflare did it, and the state never heard. What was made beside it is finished first.
  if (input.stopAfter === `${method} ${path.replace(A, "")}`) { await new Promise(resolve => setTimeout(resolve, 2_000)); writeFileSync(saved, JSON.stringify(kept)); writeFileSync(1, `\n${JSON.stringify({ stopped: true, changes })}\n`); process.exit(0); }
  return answer;
}) as typeof fetch;
const write = async (method: string, path: string, request: Request): Promise<Response> => {
  if (path.endsWith("/scripts/alchemy-state-store") && method === "PUT") {
    const form = await request.clone().formData(), metadata = form.get("metadata") as string | File, worker = [...form.values()].find((value): value is File => value instanceof File && value !== metadata)!;
    writeFileSync(stateStoreAt, JSON.stringify({ metadata: JSON.parse(typeof metadata === "string" ? metadata : await metadata.text()), code: await worker.text() }));
  }
  const list = path.slice(0, path.lastIndexOf("/")), last = path.slice(path.lastIndexOf("/") + 1), body = method === "DELETE" ? {} : await bodyOf(request);
  changes.push(`${method} ${path.replace(A, "").replace("/client/v4", "")}${body?.name ? ` (${body.name})` : ""}`);
  if (method === "DELETE") {
    if (!last) return Response.json({ success: false, errors: [{ code: 1000, message: "a delete without an id" }] }, { status: 400 });
    if (path.endsWith("/objects")) { const keys = await request.json() as string[]; kept[path] = kept[path].filter(({ key }: { key: string }) => !keys.includes(key)); return ok(keys.map(key => ({ key }))); }
    if (list.endsWith("/r2/buckets") && kept[`${path}/objects`]?.length) return Response.json({ success: false, errors: [{ code: 10008, message: "The bucket you tried to delete is not empty" }] }, { status: 409 });
    if (list.endsWith("/r2/buckets")) { drop(path); return ok({ id: last }); }
    delete kept[path];
    const items = listAt(list), index = items?.findIndex(each => each.id === last || each.name === last) ?? -1;
    if (index >= 0) items!.splice(index, 1);
    if (/workers\/scripts\/[^/]+$/.test(path)) for (const key of Object.keys(kept)) if (key.startsWith(`${path}/`)) delete kept[key];
    return ok({ id: last });
  }
  if (/service_tokens\/[^/]+\/rotate$/.test(path)) return ok({ ...kept[path.replace(/\/rotate$/, "")], client_secret: "rotated" });
  const uploaded = script(path, body);
  if (uploaded !== undefined) return ok(uploaded);
  if (method === "POST" && /^.*secrets_store\/stores\/[^/]+\/secrets$/.test(path)) {
    const made = body.map((secret: object) => ({ id: newId(), store_id: path.split("/").at(-2), status: "active", created: new Date().toISOString(), modified: new Date().toISOString(), ...secret }));
    for (const secret of made) add(path, secret);
    return ok(made);
  }
  if (method === "POST" && path === secretsAt) { const id = newId(); kept[`${secretsAt}/${id}/secrets`] = []; add(path, { id, name: body.name }); return ok({ id, name: body.name }); }
  if (method === "POST" && listAt(path)) {
    const made = { id: newId(), ...body, ...(path.endsWith("/service_tokens") ? { client_id: `${newId()}.access`, client_secret: "s3cret" } : path.endsWith("/tokens") ? { value: "tokenvalue", status: "active" } : path.endsWith("/apps") ? { aud: `aud-${newId()}` } : path.endsWith("/applications") ? { account_id: account } : path.endsWith("/buckets") ? { creation_date: new Date().toISOString() } : {}) };
    add(path, made, path.endsWith("/buckets") ? body.name : made.id);
    return ok(made);
  }
  const now = kept[path] = { ...kept[path], ...body, ...(path.includes("/workflows/") ? { name: last } : {}), id: kept[path]?.id ?? (path.includes("/workflows/") ? newId() : last) };
  const items = listAt(list), index = items?.findIndex(each => each.id === last) ?? -1;
  if (index >= 0) items![index] = now;
  return ok(now);
};

/** `SETUP_CODE`: a release's bundle of it (packages/effect-ci `test:setup`). */
const { deployHost, destroyHost } = await import(process.env.SETUP_CODE || "../infrastructure.ts") as typeof import("../infrastructure.ts");
const source = { kind: "prebuilt", template, cliVersion: "99.0.0" } as const, said: string[] = [], log = console.error;
console.error = (line: string) => { said.push(String(line)); };
/** The CLI itself, with this host bundle: what it printed is `said`. */
const ci = async (args: string[]) => {
  const cwd = join(directory, input.in!), print = console.log, cli = "../../../packages/cli/src/";
  if (!existsSync(cwd)) { execFileSync("git", ["init", "-q", cwd]); if (input.origin) execFileSync("git", ["-C", cwd, "remote", "add", "origin", input.origin]); }
  process.chdir(cwd);
  delete process.env.EFFECT_CI_WORKER_NAME;
  console.log = console.error;
  try {
    const { runInfrastructure, runTeardown } = await import(`${cli}infrastructure.ts`), { runCli } = await import(`${cli}index.ts`);
    await (args[0] === "setup" ? runInfrastructure(args.slice(1), { source, format: "text" }) : args[0] === "teardown" ? runTeardown(args.slice(1), { source, format: "text" }) : runCli(args, cwd));
    return { code: process.exitCode ?? 0, remotes: execFileSync("git", ["remote", "-v"], { encoding: "utf8" }).split("\n").filter(line => line.endsWith("(push)")).map(line => line.replace(/ .*/, "").replace("\t", " ")) };
  } finally { console.log = print; }
};
const result = await (input.op === "ci" ? ci(input.args!) : input.op === "teardown" || input.op === "list" ? destroyHost(source, { confirm: input.op === "teardown", project: input.project, apps: input.apps, shown: input.shown }) : deployHost(source, { plan: input.op === "plan", project: input.project }))
  .then(done => ({ done, error: undefined }), error => ({ done: undefined, error: String((error as Error).message ?? error) }));
console.error = log;
const has = [...listAt(`${A}/containers/applications`)!.map(each => `container app ${each.name}`), ...listAt(`${A}/access/apps`)!.map(each => `app ${each.name}`), ...listAt(`${A}/access/service_tokens`)!.map(each => `service token ${each.name}`), ...listAt(`${A}/tokens`)!.map(each => `account token ${each.name}`),
  ...listAt("/client/v4/user/tokens")!.map(each => `user token ${each.name}`), ...listAt(`${A}/r2/buckets`)!.map(each => `bucket ${each.name}`), ...Object.keys(kept).flatMap(key => /scripts\/([^/]+)\/settings$/.exec(key)?.[1] ?? []).map(each => `worker ${each}`),
  ...Object.keys(kept).flatMap(key => /workflows\/([^/]+)$/.exec(key)?.[1] ?? []).map(each => `workflow ${each}`), ...listAt(`${A}/containers/snapshots`)!.map(() => "snapshot"), ...Object.entries(kept.registry as Record<string, string[]>).flatMap(([repository, tags]) => tags.map(tag => `image ${repository.slice(account.length + 1)}:${tag}`))].sort();
writeFileSync(saved, JSON.stringify(kept));
console.log(`\n${JSON.stringify({ ...result, said, changes, has, contexts: readFileSync(contexts, "utf8").split("\n").filter(Boolean).map(line => line.trim()) })}`);
process.exit(0);
