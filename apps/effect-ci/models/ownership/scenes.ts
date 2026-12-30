// Plays the scenes of ../../domain/ownership: the real `ci setup` and `ci teardown`, typed in Ada's and Bob's projects, on Cloudflare accounts made up in memory.
import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { imageName } from "@effect-ci/ci/internal";
import { FoundNothing, LeftSome, type Made, type OnlyOne, RemovedTheHost, Stopped, SetUp, type TearDown, WentAhead, type Who as Whose } from "../../domain/ownership/ownership.ts";
import { rules, type Command } from "../../domain/ownership/rules.ts";
import { sites, type Before, type Change, type Flags, type Scene, type SetupEnds, type Site, type TeardownEnds, type Update } from "../../domain/ownership/scenes.ts";
import { account, first, r2Rule, second, type Input, type Said } from "./account.ts";

type Who = typeof Whose.Type;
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
/** Whoever has another computer is somebody else, and what they have is theirs. */
const isBob = (who: Who) => typist[who].computer !== undefined;
/** `ci <args>`, in that project. */
const type = (world: World, who: Who, args: ReadonlyArray<string>, more: Partial<Input> = {}): Promise<Said> =>
  world.run({ op: "ci", name: host, args, ...typist[who], ...world.now, ...more });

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
const by = (world: World) => world.hands(host).theirs;
/** What the account calls it. */
const kinds = { "the Worker": "worker", "the bucket": "bucket", "the Access token": "token", "the Access application": "app", "the Access application for Git": "bypass", "the workflow": "workflow", "the workflow for pushes": "push", "the images": "images" } as const satisfies Record<typeof OnlyOne.Type, string>;
/** The call that makes it. */
const making: Readonly<Record<typeof Made.Type, string>> = { "the Access token": "POST /access/service_tokens", "the Access application": "POST /access/apps", "the Worker": `PUT /workers/scripts/${host}`, "the bucket": "POST /r2/buckets",
  "the Containers": "POST /containers/applications", "the workflow": `PUT /workflows/${host}`, "the API token": "POST /tokens" };
const deleting = { "the Worker": `DELETE /workers/scripts/${host}`, "the bucket": `DELETE /r2/buckets/${host}-cache` };
/** One of the two commands, and what goes wrong with it. */
const inWords = (command: SetUp | TearDown): { readonly args: ReadonlyArray<string>; readonly more: Partial<Input> } => {
  if (command._tag === "TearDown") return { args: ["teardown", "--yes"], more: {
    ...command.refused && { fail: deleting[command.refused] }, ...command.cutOffAfter && { stopAfter: deleting[command.cutOffAfter] },
    ...command.meanwhile && { meanwhile: ({ theirs }) => theirs.images() },
  } };
  const { name, refused, cutOffAfter, version } = command;
  return { args: ["setup", ...name ? ["--name", host] : []], more: {
    ...refused && { fail: refused === "everything" ? ".*" : refused === "both workflows" ? "PUT /workflows/.*" : making[refused] },
    ...cutOffAfter && { stopAfter: cutOffAfter === "the bucket's rule" ? `PUT /r2/buckets/${host}-cache/lifecycle` : making[cutOffAfter] },
    ...version && { version: "100.0.0" },
  } };
};
const typed = async (world: World, command: SetUp | TearDown) => {
  const { args, more } = inWords(command), { error, code } = await type(world, command.by, args, more);
  if (!more.fail && !more.stopAfter && (error || code)) throw Error(`ci ${args.join(" ")}: ${error ?? code}`);
};
/** The names of what a host has only one of. */
const theOnly = [`worker ${host}`, `bucket ${host}-cache`, `service token ${host}-agents`, `app ${host}`, `app ${host}-bypass`, "app Git", `workflow ${host}`, `workflow ${host}-push`, `image ${host}-ci-images:latest`];

const does: { readonly [Tag in Before["_tag"]]: (world: World, command: Extract<Before, { readonly _tag: Tag }>) => unknown } = {
  SetUp: async (world, command) => {
    if (isBob(command.by)) return bob(world, () => typed(world, command));
    await typed(world, command);
    if (command.by === "Ada in blog") world.hands(host).on(["shop", "blog"]);
  },
  TearDown: typed,
  RunChecks: world => { by(world).runs(); by(world).cached(); },
  MakeOneByHand: (world, { what, withFiles }) => bob(world, () => { by(world)[what === "things with nearly that name" ? "other" : kinds[what]](); if (withFiles) by(world).cached(); }),
  DeleteByHand: (world, { what }) => { if (what === "the host") world.empty(); else if (what === "the images") delete world.kept()["registry"][`${first}/${host}-ci-images`]; else world.hands(host).lose(kinds[what]); },
  LoseFromRecord: (world, { what }) => ({
    "everything": () => world.forget(),
    "in which account the host is": () => record(world, row => { for (const part of [row.attr, row.props, row.input]) delete part?.accountId; }, "gone"),
    "for which project the host is": () => rmSync(join(world.files, `config/effect-ci/alchemy/state/EffectCI/${host}.setup`), { recursive: true }),
    "an earlier image": () => by(world)["lost image"](),
  })[what](),
  // The bucket's rule named no host, and nothing said that it may be emptied.
  RecordIsOld: world => {
    record(world, row => { if (row.logicalId !== "TaskCache") return; delete row.props.forceDestroy; for (const { lifecycleRules } of [row.props, row.attr]) { lifecycleRules[0].id = "expire-1-day"; lifecycleRules.push(r2Rule); } });
    by(world)["earlier rule"]();
  },
  SignInToAnotherAccount: world => { Object.assign(world.now, { account: second }); },
  LoginMayNot: world => { Object.assign(world.now, { refuses: "/tokens$" }); },
  CloudflareDoesNotSay: (world, { what }) => { Object.assign(world.now, what === "which projects use the host" ? { refuses: "/artifacts/" } : { down: what === "anything" ? "/workers/scripts/[^/]+/settings$" : "/r2/buckets/[^/]+$" }); },
};
const copied = (world: World): World => ({ ...world.copy(), now: { ...world.now }, bobs: world.bobs });
const worlds = new Map<string, Promise<World>>();
/** The account after all of it. Each is made once: a command gets a copy. */
const after = (before: ReadonlyArray<Before>): Promise<World> => {
  const last = before.at(-1), key = JSON.stringify(before);
  if (last === undefined) return Promise.resolve({ ...account(), now: {}, bobs: [] });
  if (!worlds.has(key)) worlds.set(key, after(before.slice(0, -1)).then(async from => {
    const world = copied(from), changed = await (does[last._tag] as (world: World, command: Before) => unknown)(world, last);
    return changed && typeof changed === "object" && "bobs" in changed ? changed as World : world;
  }));
  return worlds.get(key)!;
};

// ── What becomes of a command ───────────────────────────────────────────────

/** A thing in the account, as setup and teardown say it. */
const spoken = (name: string) => name === "app Git" || name === `app ${host}-bypass` ? `Access application for ${host}'s /git` : name.startsWith("snapshot") ? "1 Container snapshots"
  : name.replace(/^worker /, "Worker ").replace(/^bucket /, "R2 bucket ").replace(/^service token /, "Access service token ").replace(/^app /, "Access application ").replace(/^workflow /, "Workflow ")
    .replace(/^account token /, "API token ").replace(/^container app /, "Container application ").replace(/^image (.*-ci-images):.*/, "Container images $1").replace(/^image /, "Container image ");
const play = async (world: World, who: Who, args: ReadonlyArray<string>, more?: Partial<Input>) => {
  const had = world.has(world.now.account).join(), said = await type(world, who, args, more), command = `ci ${args.join(" ")}`, tearsDown = args.includes("teardown"), looks = tearsDown ? !args.includes("--yes") : args.includes("--plan"), text = [said.error, ...said.said].join("\n"), stops = said.error !== undefined;
  // Whoever typed it is somebody else's somebody.
  const theirs = isBob(who) ? [] : world.bobs, now = flat(world), left = [...said.has], named = (name: string) => text.includes(`  ${spoken(name)}`);
  // An earlier host's by this name, or somebody's: nothing says whose, so it is left, and named as well.
  for (const { name } of theirs) { const at = left.indexOf(name); if (name && !name.includes("effectci-") && at >= 0) left.splice(at, 1); }
  const seen: Command = { looks, stops, changed: said.changes.length > 0 || said.has.join() !== had,
    touched: theirs.filter(({ path, as }) => path && now.get(path) !== as).map(({ path }) => path),
    inTheWay: stops ? theirs.filter(({ name }) => theOnly.includes(name)).map(({ name }) => name) : [], left: tearsDown && !looks && !stops ? left : [], named: [...theOnly, ...left].filter(named), saysAllIsGone: /^Removed host /m.test(text) };
  return { text, stops, code: said.code ?? 0, left, broken: Object.entries(rules).filter(([, holds]) => !holds(seen)).map(([rule]) => `${who}, ${command}: ${rule}: ${JSON.stringify(seen)}\n${text}`) };
};

/** One command as somebody types it, and what it said. */
export const says = async (before: ReadonlyArray<Before>, who: Who, line: string, more?: Partial<Input>) => {
  const words = line.split(" "), at = words.indexOf("ci"), env = Object.fromEntries(words.slice(0, at).map(word => word.split("=") as [string, string]));
  const { error, said, changes, code } = await type(copied(await after(before)), who, words.slice(at + 1), { env, ...more });
  return { text: [...said, ...error === undefined ? [] : [error]].join("\n"), stops: error !== undefined, changes, code: code ?? 0 };
};
const say = ({ _tag, ...fields }: SetupEnds | TeardownEnds) => [_tag, ...Object.values(fields).filter(Boolean)].join(" ");
/** Every command that ends in another way than the scene says, and every rule that one broke. */
export const playScene = async ({ steps }: Scene): Promise<ReadonlyArray<string>> => {
  const wrong: string[] = [], from = await after(steps.flatMap(step => step._tag === "When" ? [step.command as Before] : []));
  for (const step of steps) if (step._tag === "Either") {
    // One after the other in one account: only what goes ahead may change it, and that is the last.
    const { command, events: [ends] } = step, world = copied(from), { args, more } = inWords(command), setsUp = command._tag === "SetUp";
    const tried = async (...args: ReadonlyArray<string>) => { const done = await play(world, command.by, args, more); wrong.push(...done.broken); return done; };
    const look = await (setsUp ? tried(...args, "--plan") : tried("teardown")), done = await tried(...args);
    if (look.stops !== done.stops) wrong.push(`${command.by}: ci ${args.join(" ")} ${done.stops ? "stops" : "goes ahead"}, and when it only looks it doesn't\n${look.text}\n${done.text}`);
    const named = async () => !(await tried(...args, "--name", host)).stops, older = async () => setsUp && !(await tried(...args, "--allow-older")).stops;
    const found = done.stops ? await named() ? new Stopped({ unless: "--name" }) : await older() ? new Stopped({ unless: "--allow-older" }) : new Stopped()
      : setsUp ? new WentAhead() : /^Nothing recorded/m.test(done.text) ? new FoundNothing() : done.code ? new LeftSome() : new RemovedTheHost();
    if (say(found) !== say(ends)) wrong.push(`${command.by}, ci ${args.join(" ")}: ${say(found)}. The scene says: ${say(ends)}\n${done.text}`);
  }
  return wrong;
};

/** What happens to these only happens when she is asked. */
export const onlyWhenAsked = ({ made, deployedByHand }: Site) => (made ?? deployedByHand) === "after she was asked";
/** Her host with the live sites, and one of its `command`s: what becomes of each. "asked": she is, and more happens after that. */
export const liveSites = async (command: "" | "--apps" | "--keep-apps" | "asked") => {
  type Live = Parameters<ReturnType<World["hands"]>["sites"]>[0][number];
  const world = copied(await after([new SetUp({ by: "Ada" })])), asked = command === "asked", here = sites.filter(site => asked || !onlyWhenAsked(site));
  const live = ({ site: name, madeBy, deployedByHand, lastDeployment }: Site): Live => ({ name, ...madeBy !== "somebody" && { by: madeBy === "her host" ? host : "effect-ci-blog" },
    ...deployedByHand && { byHand: true }, ...lastDeployment && { noLast: true }, ...name === "shop" && { durableObjects: 1 } });
  const [atOnce, later] = [here.filter(site => !site.made), here.filter(onlyWhenAsked)], [late, redeployed] = [later.filter(({ made }) => made), later.filter(({ made }) => !made)];
  world.hands(host).sites(atOnce.map(site => ({ ...live(site), ...onlyWhenAsked(site) && { byHand: false } })));
  const said = await type(world, "Ada", ["teardown", ...asked ? [] : ["--yes", ...command ? [command] : []]], { fail: `DELETE /workers/scripts/(${sites.filter(({ usedBy }) => usedBy).map(({ site }) => site).join("|")})`,
    ...asked && { ask: () => { world.hands(host).sites(late.map(live)); return true; }, meanwhile: ({ sites }) => sites(redeployed.map(live)) } });
  return { said, live: here.map(({ name, site }) => [name, said.has.includes(`worker ${site}`) ? "stays" : "goes"] as const), host: said.has.includes(`worker ${host}`) };
};

const meanwhile = ({ runs, waits, runsIn }: Update): Partial<Input> => ({
  ...runs && { running: runs === "Cloudflare doesn't say" ? "unreadable" : 1 },
  ...waits && { waiting: waits === "in one of them" ? "image-0123456789ab: available" : "approval:deploy" },
  ...(runs === "only the check that updates it" || runsIn) && { env: { ...runs === "only the check that updates it" && { EFFECT_CI_HOST_NAME: host }, ...runsIn && { EFFECT_CI_IMAGE: imageName(`FROM ${runsIn}\n`) } } },
});
/** What the host has after each of the updates. */
export const imagesAfter = async (updates: ReadonlyArray<Update>) => {
  const world = { ...account(), now: {}, bobs: [] } as World, found: string[][] = [], names = new Map<string, string>(updates.flatMap(({ uses }) => uses).map(use => [imageName(`FROM ${use}\n`), use]));
  for (const update of updates) {
    const { in: project, uses, fails } = update;
    const files = { ".agents/ci.ts": uses.map(use => `CI.image(new URL("./${use}/Dockerfile", import.meta.url));`).join("\n"), ...Object.fromEntries(uses.map(use => [`.agents/${use}/Dockerfile`, `FROM ${use}\n`])) };
    const more: Partial<Input> = { files, ...meanwhile(update), ...fails && { fail: "POST /r2/buckets" } };
    const { error, has } = await (project === "a project it doesn't name" ? world.run({ op: "setup", name: host, ...more }) : type(world, project === "shop" ? "Ada" : "Ada in blog", ["setup", "--name", host], more));
    if ((error !== undefined) !== (fails !== undefined)) throw Error(error ?? "it should have failed");
    found.push(has.flatMap(thing => { const [, name] = /^image effectci-(image-[0-9a-f]{12})-/.exec(thing) ?? []; return name ? [names.get(name) ?? name] : []; }).sort());
  }
  return found;
};

/** What the host is set to. */
const settingsOf = (world: World) => {
  const { bindings } = world.kept()[`/client/v4/accounts/${first}/workers/scripts/${host}/settings`] as { bindings: ReadonlyArray<{ name: string; type: string; text?: string }> };
  const { EFFECT_CI_INSTANCE_TYPE: size = "default", EFFECT_CI_MAX_CONTAINERS: containers, EFFECT_CI_FIRST_BUDGET: budget, ...others } = Object.fromEntries(bindings.filter(({ type }) => type === "plain_text").map(({ name, text }) => [name, text!]));
  const [access] = world.kept()[`/client/v4/accounts/${first}/access/apps`];
  return { "size of a Container": size, "Containers at once": Number(containers), "budget a month": JSON.parse(budget!).dollars as string | number, "runs at once": world.kept()[`/client/v4/accounts/${first}/workflows/${host}`].concurrency.limit as number,
    "deploys from main": world.has().some(name => name.startsWith("user token")) ? "yes" : "no", ...others, "who may sign in": JSON.stringify(access.policies) };
};
const asTyped = ({ EFFECT_CI_MAX_CONTAINERS: containers, ...flags }: Flags): [ReadonlyArray<string>, Partial<Input>] => [
  ["setup", ...Object.entries(flags).flatMap(([flag, value]) => value === true ? [flag] : [flag, String(value)])],
  containers === undefined ? {} : { env: { EFFECT_CI_MAX_CONTAINERS: String(containers) } }];
/** What each command changed. */
export const settingsAfter = async (all: ReadonlyArray<Change>) => {
  const world = { ...account(), now: {}, bobs: [] } as World, found: Array<Record<string, string | number>> = [];
  let before: Record<string, string | number> = {};
  for (const [index, { with: flags }] of all.entries()) {
    const { error } = await type(world, "Ada", ...asTyped(flags));
    if (error) throw Error(error);
    const now: Record<string, string | number> = settingsOf(world);
    // A new host comes with all of them: those that the scene speaks of.
    found.push(Object.fromEntries([...new Set([...Object.keys(before), ...Object.keys(now)])].filter(key => before[key] !== now[key] && (index > 0 || key in all[0]!.changes)).map(key => [key, now[key] ?? "none"])));
    before = now;
  }
  return found;
};
