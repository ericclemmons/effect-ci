// Plays the scenes of ../../domain/ownership: the real `ci setup` and `ci teardown`, typed in Ada's and Bob's projects, on Cloudflare accounts made up in memory.
import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { imageName } from "@effect-ci/ci/internal";
import { rules, type Command } from "../../domain/ownership/rules.ts";
import type { Before, images, onlyOne, Setup, settings, sites, Teardown, Who } from "../../domain/ownership/scenes.ts";
import { account, r2Rule, second, type Input, type Said } from "./account.ts";

const host = "effect-ci-shop", shop = "https://github.com/ada/shop.git";
type World = ReturnType<typeof account> & {
  /** How every command goes from now on: another account, a login that may do less, … */
  readonly now: Partial<Input>;
  /** What Bob made: its name, where Cloudflare keeps it, and how it is. */
  readonly bobs: ReadonlyArray<{ readonly name: string; readonly path: string; readonly as: string }>;
};
const typist: Readonly<Record<Who, Pick<Input, "in" | "origin" | "computer">>> = {
  "Ada": { in: "shop", origin: shop }, "Ada in blog": { in: "blog", origin: "https://github.com/ada/blog.git" }, "Ada in another project called shop": { in: "old/shop" },
  "Ada in a clone from a host in another account": { in: "clone/shop", origin: `https://${host}.elsewhere.workers.dev/git/shop.git` },
  "Bob in a clone of shop": { in: "clone of Bob", origin: shop, computer: "of Bob" },
};
const type = (world: World, who: Who, command: string, more: Partial<Input> = {}): Promise<Said> => {
  const words = command.split(" "), at = words.indexOf("ci"), env = Object.fromEntries(words.slice(0, at).map(word => word.split("=") as [string, string]));
  return world.run({ op: "ci", name: host, args: words.slice(at + 1), env, ...typist[who], ...world.now, ...more });
};

// ── What happened before ────────────────────────────────────────────────────

/** Everything in the account, one by one, as Cloudflare has it. */
const flat = (world: World) => new Map([...Object.entries(world.kept()), ...Object.entries(world.kept().registry)].filter(([path]) => path !== "registry").map(([path, value]) => [path, JSON.stringify(value)]));
const bob = async (world: World, does: () => unknown): Promise<World> => {
  const before = flat(world), had = [...world.has()];
  await does();
  const news = world.has().filter(name => { const at = had.indexOf(name); if (at >= 0) had.splice(at, 1); return at < 0; });
  // A list of them all changes with every one.
  const made = [...flat(world)].filter(([path, as]) => before.get(path) !== as && !/\/(apps|service_tokens|tokens|buckets|namespaces|applications|snapshots|stores)$/.test(path));
  return { ...world, bobs: [...world.bobs, ...news.map(name => ({ name, path: "", as: "" })), ...made.map(([path, as]) => ({ name: "", path, as }))] };
};
const record = (world: World, change: (row: any) => void, sealed?: "gone") => {
  const folder = join(world.files, "config/effect-ci/alchemy/state/EffectCI", host);
  for (const file of readdirSync(folder, { withFileTypes: true }).filter(file => file.isFile())) {
    const at = join(folder, file.name), text = readFileSync(at, "utf8");
    if (text.startsWith("{")) { const row = JSON.parse(text); change(row); writeFileSync(at, JSON.stringify(row)); }
    else if (sealed) rmSync(at);
  }
};
const well = async (world: World, who: Who, command: string, more?: Partial<Input>) => { const { error, code } = await type(world, who, command, more); if (error || code) throw Error(`${command}: ${error ?? code}`); };
const by = (world: World) => world.hands(host).theirs;
const kinds = { "the Worker": "worker", "the bucket": "bucket", "the Access token": "token", "the Access application": "app", "the Access application for Git": "bypass", "the workflow": "workflow", "the workflow for pushes": "push", "the images": "images" } as const satisfies Record<typeof onlyOne[number], string>;
const cutAfter: Readonly<Record<string, string>> = { "the Access token": "POST /access/service_tokens", "the Access application": "POST /access/apps", "the Worker": `PUT /workers/scripts/${host}`, "the bucket": "POST /r2/buckets",
  "the Containers": "POST /containers/applications", "the workflow": `PUT /workflows/${host}`, "the API token": "POST /tokens" };
/** The names of what a host has only one of. */
const theOnly = [`worker ${host}`, `bucket ${host}-cache`, `service token ${host}-agents`, `app ${host}`, `app ${host}-bypass`, "app Git", `workflow ${host}`, `workflow ${host}-push`, `image ${host}-ci-images:latest`];

type Happens = (world: World) => unknown;
const happens: Readonly<Record<Before, Happens>> = {
  "Ada sets the host up": world => well(world, "Ada", "ci setup"),
  "its checks run": world => { by(world).runs(); by(world).cached(); },
  "Cloudflare refuses all of her setup": world => type(world, "Ada", "ci setup", { fail: ".*" }),
  "Cloudflare refuses part of her setup": world => type(world, "Ada", "ci setup", { fail: "PUT /workflows/.*" }),
  "her setup is cut off half way": world => type(world, "Ada", "ci setup", { stopAfter: `PUT /workflows/${host}` }),
  "her setup is cut off when the bucket has its rule": world => type(world, "Ada", "ci setup", { stopAfter: `PUT /r2/buckets/${host}-cache/lifecycle` }),
  "she tears the host down": world => well(world, "Ada", "ci teardown --yes"),
  "Cloudflare refuses part of her teardown": world => type(world, "Ada", "ci teardown --yes", { fail: `DELETE /r2/buckets/${host}-cache` }),
  "Cloudflare refuses to delete the Worker in her teardown": world => type(world, "Ada", "ci teardown --yes", { fail: `DELETE /workers/scripts/${host}` }),
  "her teardown is cut off half way": world => type(world, "Ada", "ci teardown --yes", { stopAfter: `DELETE /workers/scripts/${host}` }),
  "she loses her record": world => world.forget(),
  "her record doesn't say in which account the host is": world => record(world, row => { for (const part of [row.attr, row.props, row.input]) delete part?.accountId; }, "gone"),
  "her record doesn't say for which project the host is": world => rmSync(join(world.files, `config/effect-ci/alchemy/state/EffectCI/${host}.setup`), { recursive: true }),
  "her record misses an image that an earlier version of the host used": world => by(world)["lost image"](),
  // The bucket's rule named no host, and nothing said that it may be emptied.
  "her record is from an old version": world => {
    record(world, row => { if (row.logicalId !== "TaskCache") return; delete row.props.forceDestroy; for (const { lifecycleRules } of [row.props, row.attr]) { lifecycleRules[0].id = "expire-1-day"; lifecycleRules.push(r2Rule); } });
    by(world)["earlier rule"]();
  },
  "a check still builds an image while she tears it down": world => Object.assign(world.now, { meanwhile: ({ theirs }) => theirs.images() } satisfies Partial<Input>),
  "she signs in to another account": world => Object.assign(world.now, { account: second }),
  "her login may not manage API tokens": world => Object.assign(world.now, { refuses: "/tokens$" }),
  "Cloudflare doesn't answer": world => Object.assign(world.now, { down: "/workers/scripts/[^/]+/settings$" }),
  "Cloudflare doesn't say whether there is a bucket": world => Object.assign(world.now, { down: "/r2/buckets/[^/]+$" }),
  "Cloudflare doesn't say which projects use the host": world => Object.assign(world.now, { refuses: "/artifacts/" }),
  "somebody deletes the host by hand": world => world.empty(),
  "somebody deletes its Worker by hand": world => world.hands(host).lose("worker"),
  "a newer version of effect-ci updates the host": world => well(world, "Ada", "ci setup", { version: "100.0.0" }),
  "her project blog joins the host": async world => { await well(world, "Ada in blog", `ci setup --name ${host}`); world.hands(host).on(["shop", "blog"]); },
  "her other project called shop joins the host": world => well(world, "Ada in another project called shop", `ci setup --name ${host}`),
  "Bob sets up a host by that name": world => bob(world, () => well(world, "Bob in a clone of shop", "ci setup")),
  "Bob makes a Worker by that name": world => bob(world, by(world).worker),
  "Bob replaces the bucket by his own": world => { world.hands(host).lose("bucket"); return bob(world, () => { by(world).bucket(); by(world).cached(); }); },
  "Bob makes things with nearly that name": world => bob(world, by(world).other),
};
const other: Readonly<Record<string, Happens>> = {
  ...Object.fromEntries(Object.entries(kinds).map(([thing, kind]) => [`Bob replaces ${thing}`, (world: World) => { if (kind !== "images") world.hands(host).lose(kind); return bob(world, by(world)[kind]); }])),
  ...Object.fromEntries(Object.entries(kinds).map(([thing, kind]) => [`Bob has ${thing}`, (world: World) => bob(world, by(world)[kind])])),
  ...Object.fromEntries(Object.entries(cutAfter).map(([thing, stopAfter]) => [`cut off after ${thing}`, (world: World) => type(world, "Ada", "ci setup", { stopAfter })])),
  ...Object.fromEntries(Object.entries(cutAfter).map(([thing, fail]) => [`refused ${thing}`, (world: World) => type(world, "Ada", "ci setup", { fail })])),
};
const copied = (world: World): World => ({ ...world.copy(), now: { ...world.now }, bobs: world.bobs });
const worlds = new Map<string, Promise<World>>();
/** The account after all of it. Each is made once: a command gets a copy. */
const after = (before: ReadonlyArray<string>): Promise<World> => {
  const last = before.at(-1), key = before.join("; ");
  if (last === undefined) return Promise.resolve({ ...account(), now: {}, bobs: [] });
  if (!worlds.has(key)) worlds.set(key, after(before.slice(0, -1)).then(async from => {
    const world = copied(from), changed = await ({ ...happens, ...other } as Record<string, Happens>)[last]!(world);
    return changed && typeof changed === "object" && "bobs" in changed ? changed as World : world;
  }));
  return worlds.get(key)!;
};

// ── What becomes of a command ───────────────────────────────────────────────

/** A thing in the account, as setup and teardown say it. */
const spoken = (name: string) => name === "app Git" || name === `app ${host}-bypass` ? `Access application for ${host}'s /git` : name.startsWith("snapshot") ? "1 Container snapshots"
  : name.replace(/^worker /, "Worker ").replace(/^bucket /, "R2 bucket ").replace(/^service token /, "Access service token ").replace(/^app /, "Access application ").replace(/^workflow /, "Workflow ")
    .replace(/^account token /, "API token ").replace(/^container app /, "Container application ").replace(/^image (.*-ci-images):.*/, "Container images $1").replace(/^image /, "Container image ");
const play = async (world: World, who: Who, command: string) => {
  const had = world.has(world.now.account).join(), said = await type(world, who, command), text = [said.error, ...said.said].join("\n"), stops = said.error !== undefined;
  // Whoever typed it is somebody else's somebody.
  const theirs = who.startsWith("Bob") ? [] : world.bobs, now = flat(world), left = [...said.has], named = (name: string) => text.includes(`  ${spoken(name)}`);
  // An earlier host's by this name, or somebody's: nothing says whose, so it is left, and named as well.
  for (const { name } of theirs) { const at = left.indexOf(name); if (name && !name.includes("effectci-") && at >= 0) left.splice(at, 1); }
  const seen: Command = { looks: !/^ci (setup(?!.*--plan)|teardown.*--yes)/.test(command), stops, changed: said.changes.length > 0 || said.has.join() !== had,
    touched: theirs.filter(({ path, as }) => path && now.get(path) !== as).map(({ path }) => path),
    inTheWay: stops ? theirs.filter(({ name }) => theOnly.includes(name)).map(({ name }) => name) : [], left: command.includes("teardown --yes") && !stops ? left : [], named: [...theOnly, ...left].filter(named), saysAllIsGone: /^Removed host /m.test(text) };
  return { text, stops, code: said.code ?? 0, left, broken: Object.entries(rules).filter(([, holds]) => !holds(seen)).map(([rule]) => `${who}, ${command}: ${rule}: ${JSON.stringify(seen)}\n${text}`) };
};

/** One command, and what it said. */
export const says = async (before: ReadonlyArray<string>, who: Who, command: string, more?: Partial<Input>) => {
  const { error, said, changes, code } = await type(copied(await after(before)), who, command, more);
  return { text: [...said, ...error === undefined ? [] : [error]].join("\n"), stops: error !== undefined, changes, code: code ?? 0 };
};
/** What becomes of `ci setup` and `ci teardown --yes` after `before`, and every rule that a command broke. */
export const becomes = async (before: ReadonlyArray<string>, who: Who, wanted: { readonly setup?: Setup; readonly teardown?: Teardown }) => {
  // One after the other in one account: only what goes ahead may change it, and that is the last.
  let world: World;
  const from = await after(before), broken: string[] = [], tried = async (command: string) => { const done = await play(world, who, command); broken.push(...done.broken); return done; };
  const found: { setup?: Setup; teardown?: Teardown } = {};
  if (wanted.setup) {
    world = copied(from);
    const look = await tried("ci setup --plan"), done = await tried("ci setup");
    if (look.stops !== done.stops) broken.push(`${who}: --plan ${look.stops ? "stops" : "goes ahead"}, and ci setup doesn't\n${look.text}\n${done.text}`);
    found.setup = !done.stops ? "goes ahead" : !(await tried(`ci setup --name ${host}`)).stops ? "only with --name" : !(await tried("ci setup --allow-older")).stops ? "only with --allow-older" : "stops";
  }
  if (wanted.teardown) {
    world = copied(from);
    const look = await tried("ci teardown"), done = await tried("ci teardown --yes");
    if (look.stops !== done.stops) broken.push(`${who}: ci teardown ${look.stops ? "stops" : "goes ahead"}, and with --yes it doesn't\n${look.text}\n${done.text}`);
    found.teardown = done.stops ? (await tried(`ci teardown --yes --name ${host}`)).stops ? "stops" : "only with --name" : /^Nothing recorded/m.test(done.text) ? "finds nothing" : done.code ? "leaves some, and says what" : "removes the host";
  }
  return { found, broken };
};

/** Her host with these live sites, and one of its `command`s: which sites are still there. "asked": more happens after that. */
export const liveSites = async (command: "" | keyof typeof sites[string] | "asked") => {
  type Site = Parameters<ReturnType<World["hands"]>["sites"]>[0][number];
  const world = copied(await after(["Ada sets the host up"])), before: Readonly<Record<string, Site>> = {
    "The host made it, and deployed it last": { name: "shop", by: host, durableObjects: 1 },
    "The host made it, and somebody has deployed it by hand since": { name: "blog", by: host, byHand: true },
    "The host made it, and nothing says which deployment was its last": { name: "half", by: host, noLast: true },
    "Another host made it": { name: "elsewhere", by: "effect-ci-blog" },
    "Somebody made it, by a name that a site of hers could have": { name: "admin" },
    "The host made it, and another Worker still uses it": { name: "used", by: host },
  }, late: Site = { name: "late", by: host }, news: Site = { name: "news", by: host, byHand: true }, then: Readonly<Record<string, Site>> = {
    "The host made it after Ada was asked, so she never saw it": late,
    "The host made it, and somebody deployed it by hand after Ada was asked, while others went": news,
  };
  world.hands(host).sites([...Object.values(before), ...command === "asked" ? [{ name: "news", by: host }] : []]);
  const said = await type(world, "Ada", command === "asked" ? "ci teardown" : `ci teardown --yes ${command}`.trim(), { fail: "DELETE /workers/scripts/used",
    ...command === "asked" ? { ask: () => { world.hands(host).sites([late]); return true; }, meanwhile: ({ sites }) => sites([news]) } : {} });
  const live = Object.entries({ ...before, ...command === "asked" ? then : {} }).map(([site, { name }]) => [site, said.has.includes(`worker ${name}`) ? "stays" : "goes"]);
  return { said, live: Object.fromEntries(live) as Record<string, "stays" | "goes">, host: said.has.includes(`worker ${host}`) };
};

const busy: Readonly<Record<NonNullable<typeof images[number]["updates"][number]["while"]>, Partial<Input>>> = {
  "a check runs": { running: 1 }, "Cloudflare doesn't say what runs": { running: "unreadable" }, "a check waits for a yes in one of them": { waiting: "image-0123456789ab: available" },
  "the update itself runs in tools": { env: { EFFECT_CI_IMAGE: imageName("FROM tools\n") } },
  "only the update's own check runs, and one waits for a yes in no image": { running: 1, waiting: "approval:deploy", env: { EFFECT_CI_HOST_NAME: host } },
};
/** What the host has after each of the updates. */
export const imagesAfter = async (updates: typeof images[number]["updates"]) => {
  const world = { ...account(), now: {}, bobs: [] } as World, found: string[][] = [], names = new Map(updates.flatMap(({ uses }) => uses).map(use => [imageName(`FROM ${use}\n`), use]));
  for (const { in: project, uses, while: during, and } of updates) {
    const files = { ".agents/ci.ts": uses.map(use => `CI.image(new URL("./${use}/Dockerfile", import.meta.url));`).join("\n"), ...Object.fromEntries(uses.map(use => [`.agents/${use}/Dockerfile`, `FROM ${use}\n`])) };
    const more: Partial<Input> = { files, ...during && busy[during], ...and ? { fail: "POST /r2/buckets" } : {} };
    const { error, has } = await (project === "a project it doesn't name" ? world.run({ op: "setup", name: host, ...more }) : type(world, project === "shop" ? "Ada" : "Ada in blog", `ci setup --name ${host}`, more));
    if ((error !== undefined) !== (and !== undefined)) throw Error(error ?? "it should have been cut off");
    found.push(has.flatMap(thing => { const [, name] = /^image effectci-(image-[0-9a-f]{12})-/.exec(thing) ?? []; return name ? [names.get(name) ?? name] : []; }).sort());
  }
  return found;
};

/** What the host is set to. */
const settingsOf = (world: World) => {
  const { bindings } = world.kept()[`/client/v4/accounts/${"0".repeat(32)}/workers/scripts/${host}/settings`] as { bindings: ReadonlyArray<{ name: string; type: string; text?: string }> };
  const { EFFECT_CI_INSTANCE_TYPE: size = "default", EFFECT_CI_MAX_CONTAINERS: containers, EFFECT_CI_FIRST_BUDGET: budget, ...others } = Object.fromEntries(bindings.filter(({ type }) => type === "plain_text").map(({ name, text }) => [name, text!]));
  const [access] = world.kept()[`/client/v4/accounts/${"0".repeat(32)}/access/apps`];
  return { "size of a Container": size, "Containers at once": Number(containers), "budget a month": JSON.parse(budget!).dollars as string | number, "runs at once": world.kept()[`/client/v4/accounts/${"0".repeat(32)}/workflows/${host}`].concurrency.limit as number,
    "deploys from main": world.has().some(name => name.startsWith("user token")) ? "yes" : "no", ...others, "who may sign in": JSON.stringify(access.policies) };
};
/** What each command changed. */
export const settingsAfter = async (all: typeof settings[number]["commands"]) => {
  const world = { ...account(), now: {}, bobs: [] } as World, found: Array<Record<string, string | number>> = [];
  let before: Record<string, string | number> = {};
  for (const [index, { typed }] of all.entries()) {
    await well(world, "Ada", typed);
    const now: Record<string, string | number> = settingsOf(world);
    // A new host comes with all of them: those that the scene speaks of.
    found.push(Object.fromEntries([...new Set([...Object.keys(before), ...Object.keys(now)])].filter(key => before[key] !== now[key] && (index > 0 || key in all[0]!.changes)).map(key => [key, now[key] ?? "none"])));
    before = now;
  }
  return found;
};
