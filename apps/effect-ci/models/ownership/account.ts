// Cloudflare and Ada's computer, for the real `ci setup` and `ci teardown`: accounts that keep what is written to them, a home folder, projects.
// Every request is answered here, no login is read, and nothing reaches the network. One command after the other, all in this process:
// loading Alchemy takes five times as long as a command.
import processes, { execFileSync } from "node:child_process";
import crypto, { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

// The key of a record takes most of a command, on purpose. Here there is nothing to protect.
crypto.scryptSync = ((password: string, salt: Buffer) => createHash("sha256").update(password).update(salt).digest()) as typeof crypto.scryptSync;
// Every command asks Git the same few things about its folder. Starting Git for each takes longer than all the rest.
const asked = new Map<string, () => unknown>(), real = processes.execFileSync, head = ".git/refs/heads/main";
processes.execFileSync = ((file: string, args: ReadonlyArray<string>, options: any) => {
  // What a commit has is asked in the folder of an image: the answer is only this commit's.
  const settings = join(options?.cwd ?? process.cwd(), ".git/config"), reads = args[0] === "--literal-pathspecs" && existsSync(head);
  if (file !== "git" || !(reads || /^(config --get|remote get-url|rev-parse --(path-format|show-toplevel))/.test(args.join(" "))) || !existsSync(settings)) return real(file, args, options);
  const question = JSON.stringify([args, options, process.cwd(), readFileSync(reads ? head : settings, "utf8")]);
  if (!asked.has(question)) try { const answer = real(file, args, options); asked.set(question, () => answer); } catch (error) { asked.set(question, () => { throw error; }); }
  return asked.get(question)!();
}) as typeof execFileSync;
syncBuiltinESMExports();
/** Also what a child process and Node itself see. */
const use = (variables: NodeJS.ProcessEnv) => { for (const name of Object.keys(process.env)) delete process.env[name]; Object.assign(process.env, variables); };
/** `SETUP_CODE`: a release's bundle of it (packages/effect-ci `test:setup`). */
const { SETUP_CODE } = process.env, before = { ...process.env };
// The CLI looks once, when it is loaded, whether an agent runs it.
use({ PATH: before.PATH });
const { deployHost, destroyHost } = await import(SETUP_CODE || "../../infrastructure.ts") as typeof import("../../infrastructure.ts");
const { runInfrastructure, runTeardown } = await import("../../../../packages/cli/src/infrastructure.ts"), { runCli } = await import("../../../../packages/cli/src/index.ts");
use(before);

export interface Input {
  readonly op: "setup" | "ci" | "remotes"; readonly name?: string; readonly env?: Record<string, string>;
  /** With `op: "ci"` (and `"remotes"`, the Git remotes there): the command as a person types it, in the project's repository `in`, made with this `origin` the first time. */
  readonly args?: ReadonlyArray<string>; readonly in?: string; readonly origin?: string | undefined; readonly computer?: string;
  /** The project's files from now on, as its commit; how many runs are in progress, and the step that one waiting for approval did. */
  readonly files?: Record<string, string>; readonly running?: number | "unreadable"; readonly waiting?: string;
  /** Cloudflare refuses these calls, or no answer arrives from this one on: Ctrl-C. `ask`: a person at a terminal answers. */
  readonly fail?: string; readonly stopAfter?: string; readonly ask?: (question: string) => boolean;
  /** What happens there once the first thing is deleted. */
  readonly meanwhile?: (there: ReturnType<typeof inside>) => void;
  /** The account signed in to, what this login may not read, and whether Cloudflare is down. */
  readonly account?: string; readonly refuses?: string; readonly down?: string;
  /** The version of the CLI. */
  readonly version?: string;
}
/** `code`: how the CLI exits. `stopped`: it was cut off. */
export interface Said { readonly error?: string; readonly said: string[]; readonly changes: string[]; readonly has: string[]; readonly contexts: string[]; readonly code?: number; readonly stopped?: true }
/** A live site: made by the runs of host `by` (deployed-apps.ts), which may not have said their last deployment, redeployed by hand after, with Durable Objects. */
interface Site { readonly name: string; readonly by?: string; readonly noLast?: true; readonly byHand?: boolean; readonly durableObjects?: number }

export const [first, second] = ["0".repeat(32), "2".repeat(32)] as const;
const at = (account: string) => `/client/v4/accounts/${account}`;
let ids = 1e7;
const newId = () => `${String(++ids).padStart(8, "0")}-0000-4000-8000-000000000000`;
/** By API path; a list's items are also under their own path. */
const untouched = (): Record<string, any> => ({
  "/client/v4/user": { id: "1".repeat(32), email: "ada@example.invalid" }, "/client/v4/user/tokens": [],
  ...Object.fromEntries(["/client/v4/user/tokens/permission_groups", ...[first, second].map(account => `${at(account)}/tokens/permission_groups`)].map(path => [path, ["API Tokens Write", "Workers Containers Write", "Workers Scripts Write", "Cloudchamber Write",
    "Access: Apps and Policies Write", "Access: Service Tokens Write", "Artifacts Write", "Secrets Store Write", "Workers R2 Storage Write", "Account Settings Read"]
    .map((group, index) => ({ id: String(index).padStart(32, "0"), name: group, scopes: ["com.cloudflare.api.user", "com.cloudflare.api.account"] }))])),
  registry: {},
  ...Object.fromEntries([first, second].flatMap(account => { const A = at(account); return Object.entries({
    [A]: { id: account, name: account === first ? "First" : "Second" },
    [`${A}/tokens`]: [], [`${A}/r2/buckets`]: { buckets: [] }, [`${A}/access/apps`]: [], [`${A}/access/service_tokens`]: [], [`${A}/access/organizations`]: { auth_domain: "t.cloudflareaccess.com", name: "t" },
    [`${A}/workers/durable_objects/namespaces`]: [], [`${A}/containers/applications`]: [], [`${A}/containers/snapshots`]: [], [`${A}/secrets_store/stores`]: [], [`${A}/workers/subdomain`]: { subdomain: "t" },
  }); })),
});

const realTimeout = globalThis.setTimeout;
/** Waits that are over in a moment, in the same order. The longest are for something that takes too long: a slow computer is no reason to give up. */
const soon = ((work: () => void, delay = 0, ...rest: []) => realTimeout(work, delay > 20_000 ? delay : delay / 100, ...rest)) as unknown as typeof setTimeout;
// Alchemy keeps the folders of the first command in a process. So whichever account is in use, its files are at one place, `home`.
const root = realpathSync(mkdtempSync(join(tmpdir(), "effect-ci-account-"))), home = join(root, "home"), [template, bin, pushed, contexts] = ["template", "bin", "pushed", "contexts"].map(name => join(root, name)) as [string, string, string, string];
process.once("exit", () => rmSync(root, { recursive: true, force: true }));
mkdirSync(template); mkdirSync(bin);
writeFileSync(join(template, "index.js"), "export default { fetch() { return new Response() } }");
// A docker that builds nothing: it says what it pushes, and what was in each build's context.
writeFileSync(join(bin, "docker"), `#!/bin/sh
case " $* " in
  *" push "*) for last; do :; done; echo "$last" >> '${pushed}';;
  *" build "*) found=$(cd "$4" && find . -type f | sort | tr '\\n' ' '); echo "$found" >> '${contexts}';;
esac
`, { mode: 0o755 });
/** R2 gives every new bucket this one. */
export const r2Rule = { id: "Default Multipart Abort Rule", enabled: true, conditions: { prefix: "" }, abortMultipartUploadsTransition: { condition: { type: "Age", maxAge: 604800 } } };
/** What an account has, as somebody in it sees and changes it by hand. */
const inside = (kept: Record<string, any>, account: string, name: string) => {
  const A = at(account);
  const listAt = (path: string): any[] | undefined => Array.isArray(kept[path]) ? kept[path] : path.endsWith("/r2/buckets") ? kept[path]?.buckets : undefined;
  const add = (list: string, item: any, id = item.id) => { listAt(list)!.push(item); kept[`${list}/${id}`] = item; };
  /** It is gone, with everything that Cloudflare has under it. */
  const drop = (path: string) => {
    for (const at of Object.keys(kept)) if (at === path || at.startsWith(`${path}/`)) delete kept[at];
    const items = listAt(path.slice(0, path.lastIndexOf("/"))), index = items?.findIndex(each => each.id === path.split("/").at(-1) || each.name === path.split("/").at(-1)) ?? -1;
    if (index >= 0) items!.splice(index, 1);
  };
  const theirs = {
    worker: () => { const at = `${A}/workers/scripts/${name}`; Object.assign(kept, { [`${at}/settings`]: { bindings: [{ name: "GREETING", type: "plain_text", text: "my own app" }], tags: [] }, [`${at}/script-settings`]: { tags: [] },
      [`${at}/subdomain`]: { enabled: true, previews_enabled: true }, [`${at}/versions`]: { items: [{ id: "v1", number: 1 }] }, [`${at}/deployments`]: { deployments: [] }, [`${at}/secrets`]: [] }); },
    bucket: () => { add(`${A}/r2/buckets`, { name: `${name}-cache`, creation_date: "2020-01-01T00:00:00.000Z" }, `${name}-cache`); kept[`${A}/r2/buckets/${name}-cache/lifecycle`] = { rules: [r2Rule] }; },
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
    "earlier rule": () => { for (const rule of kept[`${A}/r2/buckets/${name}-cache/lifecycle`].rules) rule.id = "expire-1-day"; kept[`${A}/r2/buckets/${name}-cache/lifecycle`].rules.push(r2Rule); },
    // The host's checks filled its task cache.
    cached: () => { kept[`${A}/r2/buckets/${name}-cache/objects`] = [{ key: "ns/a" }, { key: "ns/b" }]; },
    // An earlier version of the host's Worker started Containers from it: its record lost it.
    "lost image": () => {
      const at = `${A}/workers/scripts/${name}/versions`, lost = `effectci-image-0123456789ab-${name}-abcdefgh2345`;
      kept.registry[`${account}/${lost}`] = ["one", "two"];
      kept[at].items.push({ id: "earlier", number: 1 });
      kept[`${at}/earlier`] = { id: "earlier", number: 1, resources: { script_runtime: { containers: [{ images: { image: `registry.cloudflare.com/${account}/${lost}@sha256:${"a".repeat(64)}` } }] } } };
    },
    // Names a host called this doesn't use, or an earlier host's that is in no state.
    other: () => {
      const earlier = newId(), workspace = `effectci-workspace-${name}-abcdefgh2345`;
      kept.registry[`${account}/${workspace}`] = ["old"]; add(`${A}/containers/applications`, { id: earlier, name: workspace });
      for (const application_id of [earlier, "someone"]) add(`${A}/containers/snapshots`, { id: newId(), application_id });
      add(`${A}/r2/buckets`, { name }, name); kept[`${A}/workers/scripts/${name}-front/settings`] = { bindings: [], tags: [] };
      listAt(`${A}/workers/durable_objects/namespaces`)!.push({ id: "nsfront", name: "Rooms", script: `${name}-front`, class: "Rooms" });
      add(`${A}/containers/applications`, { id: newId(), name: "rooms", durable_objects: { namespace_id: "nsfront" } });
    },
  };
  const sites = (all: ReadonlyArray<Site>) => {
    for (const { name: site, by, noLast, byHand, durableObjects = 0 } of all) {
      const at = `${A}/workers/scripts/${site}`, made = newId(), last = byHand ? newId() : made, tags = by ? [`effect-ci-host-${by}`, ...noLast ? [] : [`effect-ci-deployment-${made}`]] : [];
      Object.assign(kept, { [`${at}/settings`]: { bindings: [], tags }, [`${at}/script-settings`]: { tags },
        [`${at}/deployments`]: { deployments: [{ id: last, created_on: new Date().toISOString(), versions: [] }] } });
      for (let index = 0; index < durableObjects; index++) listAt(`${A}/workers/durable_objects/namespaces`)!.push({ id: `ns${newId()}`, name: `${site}_Room${index}`, script: site, class: `Room${index}` });
    }
  };
  const mine = (thing: RegExp) => Object.keys(kept).filter(key => key.startsWith(A)).flatMap(key => thing.exec(key)?.[1] ?? []);
  const has = () => [...listAt(`${A}/containers/applications`)!.map(each => `container app ${each.name}`), ...listAt(`${A}/access/apps`)!.map(each => `app ${each.name}`), ...listAt(`${A}/access/service_tokens`)!.map(each => `service token ${each.name}`), ...listAt(`${A}/tokens`)!.map(each => `account token ${each.name}`),
    ...listAt("/client/v4/user/tokens")!.map(each => `user token ${each.name}`), ...listAt(`${A}/r2/buckets`)!.map(each => `bucket ${each.name}`), ...mine(/\/scripts\/([^/]+)\/settings$/).map(each => `worker ${each}`),
    ...mine(/\/workflows\/([^/]+)$/).map(each => `workflow ${each}`), ...listAt(`${A}/containers/snapshots`)!.map(each => `snapshot of ${listAt(`${A}/containers/applications`)!.find(({ id }) => id === each.application_id)?.name ?? "no application"}`), ...Object.entries(kept.registry as Record<string, string[]>).filter(([repository]) => repository.startsWith(account)).flatMap(([repository, tags]) => tags.map(tag => `image ${repository.slice(account.length + 1)}:${tag}`))].sort();
  /** Somebody deletes it by hand. */
  const lose = (kind: "worker" | "bucket" | "token" | "app" | "bypass" | "workflow" | "push") => drop(`${A}/${{
    worker: `workers/scripts/${name}`, bucket: `r2/buckets/${name}-cache`, workflow: `workflows/${name}`, push: `workflows/${name}-push`,
    token: `access/service_tokens/${listAt(`${A}/access/service_tokens`)!.find(each => each.name === `${name}-agents`)?.id}`,
    app: `access/apps/${listAt(`${A}/access/apps`)!.find(each => each.name === name)?.id}`, bypass: `access/apps/${listAt(`${A}/access/apps`)!.find(each => each.domain?.endsWith("/git"))?.id}`,
  }[kind]}`);
  /** The projects that have pushed to the host. */
  const on = (projects: ReadonlyArray<string>) => { kept[`${A}/artifacts/namespaces/${name}/repos`] = projects.map(name => ({ name })); };
  return { listAt, add, drop, lose, theirs, sites, on, mine, has };
};

/** `git init`, and `git remote add origin`. */
const repository = (folder: string, origin?: string) => {
  for (const each of ["objects", "refs"]) mkdirSync(join(folder, ".git", each), { recursive: true });
  writeFileSync(join(folder, ".git/HEAD"), "ref: refs/heads/main\n");
  writeFileSync(join(folder, ".git/config"), `[core]\n\trepositoryformatversion = 0\n\tbare = false\n${origin ? `[remote "origin"]\n\turl = ${origin}\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n` : ""}`);
};
let accounts = 0;

export const account = (from?: { readonly files: string; readonly kept: Record<string, any> }) => {
  const files = join(root, String(++accounts)), project = join(home, "project");
  let kept = from ? structuredClone(from.kept) : untouched();
  if (from) cpSync(from.files, files, { recursive: true });
  else repository(join(files, "project"));

  /** Ada's computer, or another one. */
  const swap = (computer: string | undefined) => {
    if (!computer) return;
    for (const [from, to] of [["config", "aside"], [`config ${computer}`, "config"], ["aside", `config ${computer}`]] as const) if (existsSync(join(home, from))) renameSync(join(home, from), join(home, to));
  };
  const run = async (input: Input): Promise<Said> => {
    const name = input.name ?? "shop", account = input.account ?? first, A = at(account), changes: string[] = [], said: string[] = [];
    let calls = 0, known = 0, meanwhile = input.meanwhile, stopped = false, cutOff = () => {};
    const there = inside(kept, account, name), { listAt, add, drop, mine, has } = there;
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
    const read = (path: string, asked: URLSearchParams): Response => {
      const status = asked.get("status");
      // Real pages have more in them.
      if (path.endsWith("/repos") && path in kept) { const at = Number(asked.get("cursor") ?? 0); return Response.json({ success: true, errors: [], messages: [], result: kept[path].slice(at, at + 1), result_info: { cursor: at + 1 < kept[path].length ? String(at + 1) : "" } }); }
      if (path.startsWith(`${A}/triggers/`)) return ok({ triggers: Array.isArray(kept[path]) ? kept[path] : kept[path]?.triggers ?? [] });
      const [, namespace] = /containers\/applications\/(ns.+)$/.exec(path) ?? [], application = namespace && listAt(`${A}/containers/applications`)!.find(each => each.durable_objects?.namespace_id === namespace);
      if (application) return ok(application);
      if (path in kept) return ok(kept[path]);
      const [, bucket] = /^(.*\/r2\/buckets\/[^/]+)\//.exec(path) ?? [];
      if (bucket && bucket in kept) return ok({ domains: [], rules: [], enabled: false, domain: "x", bucketId: "b" });
      if (path === `${A}/workers/scripts`) return ok(mine(/\/scripts\/([^/]+)\/settings$/).map(id => ({ id, tag: kept[`${A}/workers/scripts/${id}/tag`] ?? "theirs", tags: kept[`${A}/workers/scripts/${id}/settings`].tags })));
      if (/\/(schedules|domains|routes|queues|consumers)$/.test(path)) return ok(path.endsWith("schedules") ? { schedules: [] } : []);
      const [, workflow] = /^(.*\/workflows\/[^/]+)\/versions$/.exec(path) ?? [];
      if (workflow && workflow in kept) return ok([{ id: "v", concurrency: kept[workflow].concurrency ?? { limit: 20 }, limits: kept[workflow].limits }]);
      if (/\/instances$/.test(path) && input.running !== "unreadable") return ok(Array.from({ length: status === "running" ? input.running ?? 0 : status === "waiting" && input.waiting ? 1 : 0 }, (_, id) => ({ id: `run-${id}` })));
      if (/\/instances\/run-0$/.test(path)) return ok({ steps: [{ name: input.waiting }] });
      const code = path.includes("/r2/") ? 10006 : path.includes("/workflows/") ? 10200 : path.includes("/tokens/") ? 1003 : path.includes("/access/apps") ? 11021 : path.includes("/service_tokens/") ? 12135 : path.includes("/containers/") ? 1609 : 10007;
      return Response.json({ success: false, errors: [{ code, message: path.includes("/access/apps") ? "access.api.error.unknown_application" : path.includes("/containers/") ? "Container application not found" : "not found" }] }, { status: 404 });
    };
    // Alchemy's State Store (`EFFECT_CI_STATE_STORE=cloudflare`): the Worker that setup uploads runs here, and keeps its state between commands.
    const stateStoreAt = join(home, "state-store.json"), secretsAt = `${A}/secrets_store/stores`;
    let stateStore: Promise<any> | undefined;
    const startStateStore = async () => {
      const { metadata, code } = JSON.parse(readFileSync(stateStoreAt, "utf8")), bindings: any[] = metadata.bindings, secrets = bindings.filter(each => each.type === "secrets_store_secret");
      const require = createRequire(import.meta.url), { Miniflare } = require(require.resolve("miniflare", { paths: [realpathSync(new URL("../../node_modules/@cloudflare/vite-plugin", import.meta.url))] })), worker = new Miniflare({ resourcePersistencePath: join(home, "state-store"), workers: [{ config: {
        name: "alchemy-state-store", compatibilityDate: metadata.compatibility_date, compatibilityFlags: metadata.compatibility_flags, manifest: { mainModule: metadata.main_module, modules: { [metadata.main_module]: { type: "esm", contents: code } } },
        env: { ...Object.fromEntries(bindings.filter(each => each.type === "plain_text").map(each => [each.name, { type: "text", value: each.text }])), ...Object.fromEntries(secrets.map(each => [each.name, { type: "secrets-store-secret", storeId: each.store_id, secretName: each.secret_name }])),
          Store: { type: "durable-object", worker: "alchemy-state-store", exportName: "Store" } },
        exports: { Store: { type: "durable-object", storage: "sqlite" } },
      } }] });
      for (const each of secrets) await (await worker.getSecretsStoreSecretAPI(each.name))().create(listAt(`${secretsAt}/${each.store_id}/secrets`)!.find(secret => secret.name === each.secret_name).value);
      return worker;
    };
    const cloudflare = async (asked: string | URL | Request, init?: RequestInit): Promise<Response> => {
      if (stopped) return new Promise(() => {});
      calls++;
      const request = new Request(asked, init), url = new URL(request.url), path = url.pathname.replaceAll("%2F", "/"), { method } = request;
      if (url.hostname === "registry.npmjs.org") return Response.json({ name: "effect-ci", version: "99.0.0" });
      if (path.endsWith("/credentials")) return ok({ username: "u", password: "p" });
      if (url.pathname === "/capabilities" && request.headers.has("cf-access-client-id")) return Response.json({});
      if (url.hostname.startsWith("alchemy-state-store.") && existsSync(stateStoreAt)) return (stateStore ??= startStateStore().catch(error => { writeFileSync(2, `the State Store does not start: ${error.stack}\n`); throw error; })).then(worker => worker.dispatchFetch(url, { method, headers: [...request.headers] as never, ...(request.body ? { body: request.body as never, duplex: "half" } : {}) })) as unknown as Response;
      if (url.hostname.endsWith(".workers.dev")) return new Response(null, { status: 302, headers: { location: "https://t.cloudflareaccess.com/cdn-cgi/access/login/x" } });
      if (url.hostname === "registry.cloudflare.com") {
        // Two images are pushed at once: the file is only read, or one that comes in between is lost.
        const refs = readFileSync(pushed, "utf8").split("\n").slice(0, -1), before = known;
        known = refs.length;
        for (const ref of refs.slice(before)) { const [at, to] = ref.replace("registry.cloudflare.com/", "").split(/:(?=[^:]*$)/) as [string, string]; kept.registry[at] = [...new Set([...kept.registry[at] ?? [], to])]; }
        const [, repository = "", tag = ""] = /^\/v2\/(.+)\/(?:manifests|tags)\/(.+)$/.exec(path) ?? [];
        if (path.endsWith("_catalog")) return Response.json({ repositories: Object.keys(kept.registry) });
        if (path.endsWith("/tags/list")) return Response.json({ tags: kept.registry[repository] ?? [] });
        if (method === "DELETE") { changes.push(`DELETE image ${repository.slice(account.length + 1)}:${tag}`); kept.registry[repository] = kept.registry[repository].filter((each: string) => each !== tag); }
        if (method === "HEAD" && !tag.startsWith("sha256:") && !kept.registry[repository]?.includes(tag)) return new Response(null, { status: 404 });
        return new Response(null, { status: method === "DELETE" ? 202 : 200, headers: { "docker-content-digest": tag.startsWith("sha256:") ? tag : `sha256:${createHash("sha256").update(`${repository} ${tag}`).digest("hex")}` } });
      }
      if (url.hostname !== "api.cloudflare.com") throw new Error(`no network: ${url.hostname}`);
      if (path.endsWith("/containers/image-preparations")) return ok({ status: "ready" });
      if (input.refuses && new RegExp(input.refuses).test(path)) return Response.json({ success: false, errors: [{ code: 9109, message: "Unauthorized" }] }, { status: 403 });
      if (input.down && new RegExp(input.down).test(path)) return new Response("{}", { status: 500 });
      if (method === "GET") return read(path, url.searchParams);
      if (input.fail && new RegExp(`^(?:${input.fail})$`).test(`${method} ${path.replace(A, "")}`)) return method === "DELETE" && path.includes("/workers/scripts/")
        ? Response.json({ success: false, errors: [{ code: 10064, message: "another Worker still binds to it" }] }, { status: 400 }) : method === "DELETE"
        ? Response.json({ success: false, errors: [{ code: 10008, message: "The bucket you tried to delete is not empty" }] }, { status: 409 }) : Response.json({ success: false, errors: [{ code: 1000, message: "You need the Workers Paid plan" }] }, { status: 403 });
      const answer = await write(method, path, request);
      if (method === "DELETE") { meanwhile?.(there); meanwhile = undefined; }
      // Ctrl-C: Cloudflare did it, and the state never heard. What was made beside it is finished first.
      if (input.stopAfter === `${method} ${path.replace(A, "")}`) {
        for (let before = -1; before !== calls;) { before = calls; await new Promise(resolve => realTimeout(resolve, 150)); }
        stopped = true; cutOff(); return new Promise(() => {});
      }
      return answer;
    };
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
        drop(path);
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

    const saved = { env: { ...process.env }, cwd: process.cwd(), fetch: globalThis.fetch, error: console.error, log: console.log, write: process.stderr.write };
    // Nothing of this process's own is left in it: no login, no home, no settings.
    writeFileSync(pushed, ""); writeFileSync(contexts, "");
    renameSync(files, home); swap(input.computer);
    use({ PATH: `${bin}:${saved.env.PATH}`, HOME: home, XDG_CONFIG_HOME: join(home, "config"), CLOUDFLARE_API_TOKEN: "fixture-only", CLOUDFLARE_ACCOUNT_ID: account, ALCHEMY_STATE_PASSPHRASE: "fixture-only",
      ...(input.in ? {} : { EFFECT_CI_WORKER_NAME: name }), ...input.env });
    process.chdir(project);
    globalThis.fetch = cloudflare as typeof fetch;
    // The State Store is a real process, and Alchemy gives up on one that takes too long.
    if (input.env?.EFFECT_CI_STATE_STORE !== "cloudflare") globalThis.setTimeout = soon;
    console.error = console.log = (line: string) => { said.push(...String(line).split("\n")); };
    process.stderr.write = (() => true) as typeof process.stderr.write;
    const source = { kind: "prebuilt", template, cliVersion: input.version ?? "99.0.0" } as const;
    /** The files of the project, as its commit. */
    const commit = () => {
      if (!input.files) return;
      const date = "2026-01-01T00:00:00Z", env = { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date }; // The same files, the same commit.
      const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { env });
      rmSync(head, { force: true });
      for (const old of readdirSync(".")) if (old !== ".git") rmSync(old, { recursive: true });
      for (const [path, text] of Object.entries(input.files)) { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); }
      git("add", "-A"); git("commit", "-qm", "c", "--allow-empty");
    };
    /** The CLI itself, with this host bundle. */
    const ci = async ([command, ...args]: ReadonlyArray<string>) => {
      const cwd = join(home, input.in!), options = { source, format: "text", interactive: false } as const;
      if (!existsSync(cwd)) repository(cwd, input.origin);
      process.chdir(cwd); commit();
      if (input.op === "remotes") return said.push(...execFileSync("git", ["remote", "-v"], { encoding: "utf8" }).split("\n").filter(line => line.endsWith("(push)")).map(line => line.replace(/ .*/, "").replace("\t", " ")));
      await (command === "setup" ? runInfrastructure(args, options, { deploy: deployHost, interactive: false }) : command === "teardown" ? runTeardown(args, options, { destroy: destroyHost as never, interactive: input.ask !== undefined, ask: async question => input.ask!(question) }) : runCli([command!, ...args], cwd));
    };
    try {
      if (!input.in) commit();
      const cut = new Promise<{ readonly stopped: true }>(resolve => { cutOff = () => resolve({ stopped: true }); });
      const result = await Promise.race([cut, (input.op === "ci" || input.op === "remotes" ? ci(input.args ?? []) : deployHost(source, { plan: false })).then(() => ({}), (error: Error) => ({ error: error.message }))]);
      return { ...result, said, changes, has: has(), contexts: readFileSync(contexts, "utf8").split("\n").filter(Boolean).map(line => line.trim()), ...(process.exitCode ? { code: Number(process.exitCode) } : {}) };
    } finally {
      stopped = true;
      await (await stateStore)?.dispose();
      use(saved.env); process.chdir(saved.cwd); process.exitCode = undefined;
      globalThis.fetch = saved.fetch; globalThis.setTimeout = realTimeout; console.error = saved.error; console.log = saved.log; process.stderr.write = saved.write;
      swap(input.computer); renameSync(home, files);
    }
  };
  return { files, run, kept: () => kept, copy: () => account({ files, kept }),
    /** What somebody does there by hand. */
    hands: (name: string) => inside(kept, first, name), has: (account: string = first) => inside(kept, account, "").has(),
    /** Everything in the account is deleted by hand. */
    empty: () => { kept = untouched(); },
    /** Ada's computer without its record. */
    forget: () => rmSync(join(files, "config"), { recursive: true, force: true }) };
};
