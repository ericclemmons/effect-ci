// Is this ours to change or delete? The scenes: what `ci setup` and `ci teardown` do with what they find in a Cloudflare account.
// People own this folder; the words are in ownership.ts, and what holds for every command in rules.ts.
//
// `when` this has happened, in this order, a command ends like that: `either` this one or that one, each on its own from there.
// Each is also typed so that it only looks (`ci setup --plan`, `ci teardown`). That says the same, and changes nothing.
import { Story, type WhenStep } from "@alchemy.run/domain/Story";
import { CloudflareDoesNotSay, DeleteByHand, FoundNothing, LeftSome, LoginMayNot, LoseFromRecord, Made, MakeOneByHand, OnlyOne, RecordIsOld, RemovedTheHost, RunChecks,
  SetUp, SignInToAnotherAccount, Stopped, TearDown, WentAhead } from "./ownership.ts";

const { when } = Story;
const [ada, adaInBlog, adaInAnotherShop, adaInAClone, bob] =
  ["Ada", "Ada in blog", "Ada in another project called shop", "Ada in a clone from a host in another account", "Bob in a clone of shop"] as const;

/** What happened in the account before. */
export type Before = SetUp | TearDown | RunChecks | MakeOneByHand | DeleteByHand | LoseFromRecord | RecordIsOld | SignInToAnotherAccount | LoginMayNot | CloudflareDoesNotSay;
export type SetupEnds = InstanceType<(typeof SetUp.events)[number]>;
export type TeardownEnds = InstanceType<(typeof TearDown.events)[number]>;
export interface Either { readonly _tag: "Either"; readonly command: SetUp | TearDown; readonly events: readonly [SetupEnds | TeardownEnds] }
export interface Scene { readonly name: string; readonly steps: ReadonlyArray<WhenStep<Before> | Either> }
const either = <Command extends SetUp | TearDown>(command: Command, ends: Command extends SetUp ? SetupEnds : TeardownEnds): Either => ({ _tag: "Either", command, events: [ends] });
const scene = (name: string, ...steps: Scene["steps"]): Scene => ({ name, steps });

export const scenes: ReadonlyArray<Scene> = [

  scene("Nobody uses the name",
    either(new SetUp({ by: ada }), new WentAhead()),
    either(new TearDown({ by: ada }), new FoundNothing()),
  ),
  scene("Nobody uses the name, and her login may not make an API token for the host",
    when(new LoginMayNot({ what: "manage API tokens" })),
    either(new SetUp({ by: ada }), new WentAhead()),
  ),
  scene("It is her host",
    when(new SetUp({ by: ada })),
    when(new RunChecks()),
    either(new SetUp({ by: ada }), new WentAhead()),
    either(new TearDown({ by: ada }), new RemovedTheHost()),
  ),
  scene("It is her host, and Bob has things with nearly its name",
    when(new SetUp({ by: ada })),
    when(new MakeOneByHand({ what: "things with nearly that name" })),
    either(new SetUp({ by: ada }), new WentAhead()),
    either(new TearDown({ by: ada }), new LeftSome()),
  ),

  // ── It may be somebody else's ─────────────────────────────────────────────
  scene("Bob has a Worker by the host's name",
    when(new MakeOneByHand({ what: "the Worker" })),
    either(new SetUp({ by: ada }), new Stopped()),
    either(new TearDown({ by: ada }), new Stopped()),
  ),
  scene("Her host was deleted by hand, and Bob has the name now",
    when(new SetUp({ by: ada })),
    when(new DeleteByHand({ what: "the host" })),
    when(new SetUp({ by: bob })),
    either(new SetUp({ by: ada }), new Stopped()),
    either(new TearDown({ by: ada }), new Stopped()),
    either(new SetUp({ by: bob }), new WentAhead()),
    either(new TearDown({ by: bob }), new RemovedTheHost()),
  ),
  scene("… and what her record says is only half a host",
    when(new SetUp({ by: ada, refused: "both workflows" })),
    when(new DeleteByHand({ what: "the host" })),
    when(new SetUp({ by: bob })),
    either(new SetUp({ by: ada }), new Stopped()),
    either(new TearDown({ by: ada }), new Stopped()),
  ),
  scene("… or no host at all",
    when(new SetUp({ by: ada, refused: "everything" })),
    when(new SetUp({ by: bob })),
    either(new SetUp({ by: ada }), new Stopped()),
    either(new TearDown({ by: ada }), new Stopped()),
  ),
  scene("… and has only a Worker, that is no host",
    when(new SetUp({ by: ada })),
    when(new DeleteByHand({ what: "the host" })),
    when(new MakeOneByHand({ what: "the Worker" })),
    either(new SetUp({ by: ada }), new Stopped()),
    either(new TearDown({ by: ada }), new Stopped()),
  ),
  scene("She has lost her record",
    when(new SetUp({ by: ada })),
    when(new LoseFromRecord({ what: "everything" })),
    either(new SetUp({ by: ada }), new Stopped()),
    either(new TearDown({ by: ada }), new Stopped()),
  ),
  scene("Her record doesn't say in which account the host is",
    when(new SetUp({ by: ada })),
    when(new LoseFromRecord({ what: "in which account the host is" })),
    either(new TearDown({ by: ada }), new Stopped()),
  ),
  scene("She is signed in to another account than the host's",
    when(new SetUp({ by: ada })),
    when(new SignInToAnotherAccount()),
    either(new SetUp({ by: ada }), new Stopped()),
    either(new TearDown({ by: ada }), new Stopped()),
  ),
  scene("Cloudflare doesn't answer",
    when(new SetUp({ by: ada })),
    when(new CloudflareDoesNotSay({ what: "anything" })),
    either(new SetUp({ by: ada }), new Stopped()),
    either(new TearDown({ by: ada }), new Stopped()),
  ),
  scene("… to only one question",
    when(new SetUp({ by: ada })),
    when(new CloudflareDoesNotSay({ what: "whether there is a bucket" })),
    either(new SetUp({ by: ada }), new Stopped()),
    either(new TearDown({ by: ada }), new Stopped()),
  ),

  // ── It may be another project's ───────────────────────────────────────────
  scene("Others in the account of her host",
    when(new SetUp({ by: ada })),
    either(new SetUp({ by: adaInAnotherShop }), new Stopped({ unless: "--name" })),
    either(new TearDown({ by: adaInAnotherShop }), new Stopped({ unless: "--name" })),
    either(new SetUp({ by: adaInAClone }), new Stopped({ unless: "--name" })),
    either(new TearDown({ by: adaInAClone }), new Stopped({ unless: "--name" })),
    either(new SetUp({ by: bob }), new Stopped()), // he has no record: only her computer can
    either(new TearDown({ by: bob }), new Stopped()),
  ),
  scene("Two projects on one host",
    when(new SetUp({ by: ada })),
    when(new SetUp({ by: adaInBlog, name: true })),
    either(new SetUp({ by: ada }), new WentAhead()),
    either(new TearDown({ by: ada }), new Stopped({ unless: "--name" })),
    either(new SetUp({ by: adaInBlog }), new WentAhead()),
    either(new TearDown({ by: adaInBlog }), new Stopped({ unless: "--name" })),
  ),
  scene("Two projects of one name on one host",
    when(new SetUp({ by: ada })),
    when(new SetUp({ by: adaInAnotherShop, name: true })),
    either(new SetUp({ by: adaInAnotherShop }), new WentAhead()),
    either(new TearDown({ by: adaInAnotherShop }), new Stopped({ unless: "--name" })),
  ),
  scene("Nobody can tell which projects are on it",
    when(new SetUp({ by: ada })),
    when(new CloudflareDoesNotSay({ what: "which projects use the host" })),
    either(new SetUp({ by: ada }), new WentAhead()),
    either(new TearDown({ by: ada }), new Stopped({ unless: "--name" })),
  ),
  scene("Her record doesn't say for which project the host is",
    when(new SetUp({ by: ada })),
    when(new LoseFromRecord({ what: "for which project the host is" })),
    either(new SetUp({ by: ada }), new WentAhead()),
    either(new TearDown({ by: ada }), new Stopped({ unless: "--name" })),
  ),

  // ── Half made, half gone, or changed since ────────────────────────────────
  scene("Her first setup failed half way",
    when(new SetUp({ by: ada, refused: "both workflows" })),
    either(new SetUp({ by: ada }), new WentAhead()),
    either(new TearDown({ by: ada }), new RemovedTheHost()),
    either(new SetUp({ by: adaInAnotherShop }), new Stopped({ unless: "--name" })),
    either(new TearDown({ by: adaInAnotherShop }), new Stopped({ unless: "--name" })),
  ),
  scene("Her first setup was cut off half way",
    when(new SetUp({ by: ada, cutOffAfter: "the workflow" })),
    either(new SetUp({ by: ada }), new WentAhead()),
    either(new TearDown({ by: ada }), new LeftSome()),
  ),
  scene("Her first setup was cut off, and only the bucket itself says that it is hers",
    when(new SetUp({ by: ada, cutOffAfter: "the bucket's rule" })),
    either(new SetUp({ by: ada }), new WentAhead()),
    either(new TearDown({ by: ada }), new RemovedTheHost()),
  ),
  scene("A check still builds an image while she tears it down",
    when(new SetUp({ by: ada })),
    either(new TearDown({ by: ada, meanwhile: "a check still builds an image" }), new RemovedTheHost()),
  ),
  scene("Her teardown failed half way",
    when(new SetUp({ by: ada })),
    when(new RunChecks()),
    when(new TearDown({ by: ada, refused: "the bucket" })),
    either(new SetUp({ by: ada }), new Stopped()),
    either(new TearDown({ by: ada }), new RemovedTheHost()),
  ),
  scene("Her teardown was cut off half way",
    when(new SetUp({ by: ada })),
    when(new RunChecks()),
    when(new TearDown({ by: ada, cutOffAfter: "the Worker" })),
    either(new SetUp({ by: ada }), new Stopped()),
    either(new TearDown({ by: ada }), new RemovedTheHost()),
  ),
  scene("… and Bob has replaced the bucket that was left",
    when(new SetUp({ by: ada })),
    when(new RunChecks()),
    when(new TearDown({ by: ada, refused: "the bucket" })),
    when(new DeleteByHand({ what: "the bucket" })),
    when(new MakeOneByHand({ what: "the bucket", withFiles: true })),
    either(new SetUp({ by: ada }), new Stopped()),
    either(new TearDown({ by: ada }), new Stopped()),
  ),
  scene("Only its Worker was deleted by hand",
    when(new SetUp({ by: ada })),
    when(new DeleteByHand({ what: "the Worker" })),
    either(new SetUp({ by: ada }), new Stopped()),
    either(new TearDown({ by: ada }), new RemovedTheHost()),
  ),
  scene("A newer version of effect-ci is on it",
    when(new SetUp({ by: ada })),
    when(new SetUp({ by: ada, version: "a newer one" })),
    either(new SetUp({ by: ada }), new Stopped({ unless: "--allow-older" })),
    either(new TearDown({ by: ada }), new RemovedTheHost()),
  ),
  scene("Her login may no longer do everything that setup did",
    when(new SetUp({ by: ada })),
    when(new LoginMayNot({ what: "manage API tokens" })),
    either(new SetUp({ by: ada }), new Stopped()), // it would leave out, and so delete, the host's own API token
  ),
  scene("She has torn it down",
    when(new SetUp({ by: ada })),
    when(new RunChecks()),
    when(new TearDown({ by: ada })),
    either(new SetUp({ by: ada }), new WentAhead()),
    either(new TearDown({ by: ada }), new FoundNothing()),
  ),
  scene("She set it up long ago",
    when(new SetUp({ by: ada })),
    when(new RecordIsOld()),
    when(new LoseFromRecord({ what: "an earlier image" })),
    when(new RunChecks()),
    either(new SetUp({ by: ada }), new WentAhead()),
    either(new TearDown({ by: ada }), new RemovedTheHost()),
  ),
  scene("She set it up long ago, and her teardown failed half way",
    when(new SetUp({ by: ada })),
    when(new RecordIsOld()),
    when(new RunChecks()),
    when(new TearDown({ by: ada, refused: "the bucket" })),
    either(new TearDown({ by: ada }), new RemovedTheHost()),
  ),
  scene("… before it got to the bucket, and Bob has replaced that",
    when(new SetUp({ by: ada })),
    when(new RecordIsOld()),
    when(new TearDown({ by: ada, refused: "the Worker" })),
    when(new DeleteByHand({ what: "the bucket" })),
    when(new MakeOneByHand({ what: "the bucket", withFiles: true })),
    either(new SetUp({ by: ada }), new Stopped()),
    either(new TearDown({ by: ada }), new Stopped()),
  ),
  scene("She set it up long ago, and Bob has a bucket by its name",
    when(new SetUp({ by: ada })),
    when(new RecordIsOld()),
    when(new DeleteByHand({ what: "the bucket" })),
    when(new MakeOneByHand({ what: "the bucket", withFiles: true })),
    either(new TearDown({ by: ada }), new LeftSome()), // known gap: without files in it, his bucket is deleted
  ),
];

// ── Bob has one thing by the name that the host would use ───────────────────
// Both commands stop, and name it.

const bothStop = [either(new SetUp({ by: ada }), new Stopped()), either(new TearDown({ by: ada }), new Stopped())];
export const bobHasOne = OnlyOne.literals.map((what) => scene(`Bob has ${what} by the name of her host`,
  when(new MakeOneByHand({ what })), ...bothStop));
/** Only the images can't show whose they are then: they are the host's as long as its Worker is. */
export const bobHasReplacedOne = OnlyOne.literals.filter((what) => what !== "the images").map((what) => scene(`Bob has replaced ${what} of her host`,
  when(new SetUp({ by: ada })), when(new DeleteByHand({ what })), when(new MakeOneByHand({ what })), ...bothStop));

// ── Her first setup got only so far ─────────────────────────────────────────

/** It is cut off right after Cloudflare made this: her record doesn't have it, so nothing shows whose it is, except where her Worker does. */
const cutOff: Readonly<Record<typeof Made.Type, readonly [setup: SetupEnds, teardown: TeardownEnds]>> = {
  "the Access token": [new Stopped(), new Stopped()],
  "the Access application": [new Stopped(), new Stopped()],
  "the Worker": [new Stopped(), new Stopped()],
  "the bucket": [new Stopped(), new Stopped()],
  "the Containers": [new WentAhead(), new RemovedTheHost()],
  "the workflow": [new WentAhead(), new LeftSome()],
  "the API token": [new WentAhead(), new LeftSome()], // there may be any number by one name
};
export const cutOffAfter = Made.literals.map((made) => scene(`Her first setup is cut off after Cloudflare made ${made}`,
  when(new SetUp({ by: ada, cutOffAfter: made })), either(new SetUp({ by: ada }), cutOff[made][0]), either(new TearDown({ by: ada }), cutOff[made][1])));
export const refused = Made.literals.map((made) => scene(`Cloudflare refuses her first setup ${made}: she can go on`,
  when(new SetUp({ by: ada, refused: made })), either(new SetUp({ by: ada }), new WentAhead()), either(new TearDown({ by: ada }), new RemovedTheHost())));

// ── The live sites her host deployed ────────────────────────────────────────
// `ci teardown --yes` stops while there is one that is the host's. She has to say what becomes of them: `--apps` or `--keep-apps`.

export interface Site {
  readonly name: string;
  /** What it is called in the account. */
  readonly site: string;
  readonly madeBy: "her host" | "another host" | "somebody";
  /** "after she was asked": while others go. She never saw it, or not like this. */
  readonly made?: "after she was asked";
  readonly deployedByHand?: "since the host did" | "after she was asked";
  readonly lastDeployment?: "not recorded";
  readonly usedBy?: "another Worker";
  readonly "--apps": "goes" | "stays";
  readonly "--keep-apps": "stays";
}
export const sites: ReadonlyArray<Site> = [
  { name: "The host made it, and deployed it last", site: "shop", madeBy: "her host", "--apps": "goes", "--keep-apps": "stays" },
  { name: "The host made it, and somebody has deployed it by hand since", site: "blog", madeBy: "her host", deployedByHand: "since the host did", "--apps": "stays", "--keep-apps": "stays" },
  { name: "The host made it, and nothing says which deployment was its last", site: "half", madeBy: "her host", lastDeployment: "not recorded", "--apps": "stays", "--keep-apps": "stays" },
  { name: "Another host made it", site: "elsewhere", madeBy: "another host", "--apps": "stays", "--keep-apps": "stays" },
  { name: "Somebody made it, by a name that a site of hers could have", site: "admin", madeBy: "somebody", "--apps": "stays", "--keep-apps": "stays" },
  { name: "The host made it, and another Worker still uses it", site: "used", madeBy: "her host", usedBy: "another Worker", "--apps": "stays", "--keep-apps": "stays" },
  { name: "The host made it after Ada was asked, so she never saw it", site: "late", madeBy: "her host", made: "after she was asked", "--apps": "stays", "--keep-apps": "stays" },
  { name: "The host made it, and somebody deployed it by hand after Ada was asked, while others went", site: "news", madeBy: "her host", deployedByHand: "after she was asked", "--apps": "stays", "--keep-apps": "stays" },
];

// ── The images on a host ────────────────────────────────────────────────────

export type Image = "tools" | "database";
/** `ci setup` in one project after the other. Each brings the images that its checks use, and `has` is what the host has then. */
export interface Update {
  readonly in: "shop" | "blog" | "a project it doesn't name"; readonly uses: ReadonlyArray<Image>; readonly has: ReadonlyArray<Image>;
  /** What runs on the host meanwhile. */
  readonly runs?: "a check" | "only the check that updates it" | "Cloudflare doesn't say";
  /** A check there waits for a yes. */
  readonly waits?: "in one of them" | "in no image";
  /** The update itself runs in this one. */
  readonly runsIn?: Image;
  readonly fails?: "before the host has them";
}
export const images: ReadonlyArray<{ readonly name: string; readonly updates: ReadonlyArray<Update> }> = [
  { name: "One that nobody uses any more goes with the second update, so that the host can be rolled back once", updates: [
    { in: "shop", uses: ["tools", "database"], has: ["tools", "database"] },
    { in: "shop", uses: ["tools"], has: ["tools", "database"] },
    { in: "shop", uses: ["tools"], has: ["tools"] },
  ] },
  { name: "… and stays when it is used again in between", updates: [
    { in: "shop", uses: ["tools"], has: ["tools"] },
    { in: "shop", uses: [], has: ["tools"] },
    { in: "shop", uses: ["tools"], has: ["tools"] },
    { in: "shop", uses: [], has: ["tools"] },
  ] },
  { name: "… and as long as a check may be in it", updates: [
    { in: "shop", uses: ["tools"], has: ["tools"] },
    { in: "shop", uses: [], has: ["tools"] },
    { in: "shop", uses: [], has: ["tools"], runs: "a check" },
    { in: "shop", uses: [], has: ["tools"], waits: "in one of them" },
    { in: "shop", uses: [], has: ["tools"], runs: "Cloudflare doesn't say" },
    { in: "shop", uses: [], has: ["tools"], runsIn: "tools" },
    { in: "shop", uses: [], has: [], runs: "only the check that updates it", waits: "in no image" },
  ] },
  { name: "Another project's updates leave them alone", updates: [
    { in: "shop", uses: ["tools"], has: ["tools"] },
    { in: "blog", uses: ["database"], has: ["tools", "database"] },
    { in: "blog", uses: [], has: ["tools", "database"] },
    { in: "blog", uses: [], has: ["tools"] },
    { in: "a project it doesn't name", uses: [], has: ["tools"] },
    { in: "shop", uses: [], has: ["tools"] },
    { in: "shop", uses: [], has: [] },
  ] },
  { name: "One that two projects use goes only after both have stopped", updates: [
    { in: "shop", uses: ["tools"], has: ["tools"] },
    { in: "blog", uses: ["tools"], has: ["tools"] },
    { in: "shop", uses: [], has: ["tools"] },
    { in: "shop", uses: [], has: ["tools"] },
    { in: "blog", uses: [], has: ["tools"] },
    { in: "blog", uses: [], has: [] },
  ] },
  { name: "One of which nobody knows whose it is always stays", updates: [
    { in: "a project it doesn't name", uses: ["tools"], has: ["tools"] },
    { in: "shop", uses: ["tools"], has: ["tools"] },
    { in: "shop", uses: [], has: ["tools"] },
    { in: "shop", uses: [], has: ["tools"] },
  ] },
  { name: "One from a setup that failed goes when nobody uses it", updates: [
    { in: "shop", uses: ["tools"], has: ["tools"], fails: "before the host has them" },
    { in: "shop", uses: [], has: [] },
  ] },
];

// ── Settings ────────────────────────────────────────────────────────────────

/** What she types with `ci setup`, as she types it. */
export interface Flags {
  readonly "--instance-type"?: "default" | "standard-4"; readonly "--max-runs"?: number; readonly "--budget"?: number | "off";
  readonly "--deploy-from-main"?: true; readonly "--no-deploy-from-main"?: true;
  /** In front of it. */
  readonly EFFECT_CI_MAX_CONTAINERS?: number;
}
export interface Settings {
  readonly "budget a month": number | "off"; readonly "runs at once": number; readonly "Containers at once": number;
  readonly "size of a Container": "default" | "standard-4"; readonly "deploys from main": "yes" | "no";
}
/** One `ci setup` after the other, and what each changes on the host. Everything else stays as it was. */
export interface Change { readonly with: Flags; readonly changes: Partial<Settings> }
export const settings: ReadonlyArray<{ readonly name: string; readonly setups: ReadonlyArray<Change> }> = [
  { name: "An update changes only what it names", setups: [
    { with: {}, changes: { "budget a month": 10, "runs at once": 20, "Containers at once": 20, "size of a Container": "default", "deploys from main": "no" } },
    { with: { "--instance-type": "standard-4", "--max-runs": 5 }, changes: { "size of a Container": "standard-4", "runs at once": 5 } },
    { with: {}, changes: {} },
    { with: { "--max-runs": 9 }, changes: { "runs at once": 9 } },
    { with: { EFFECT_CI_MAX_CONTAINERS: 40 }, changes: { "Containers at once": 40 } },
    { with: { "--instance-type": "default" }, changes: { "size of a Container": "default" } },
  ] },
  { name: "What was turned off stays off", setups: [
    { with: { "--deploy-from-main": true, "--budget": "off" }, changes: { "deploys from main": "yes", "budget a month": "off" } },
    { with: {}, changes: {} },
    { with: { "--no-deploy-from-main": true }, changes: { "deploys from main": "no" } },
    { with: {}, changes: {} },
  ] },
];

// ── Versions ────────────────────────────────────────────────────────────────

/** What is on the host, what she has, and whether `ci setup` goes ahead. With `--allow-older` it always does. */
export interface Versions { readonly host: string; /** Not a release: made from later commits. */ readonly andLaterCommits?: true; readonly hers: string; readonly setup: "goes ahead" | "stops" }
export const versions: ReadonlyArray<Versions> = [
  { host: "0.1.200", hers: "0.1.200", setup: "goes ahead" },
  { host: "0.1.200", hers: "0.1.201", setup: "goes ahead" },
  { host: "0.1.200", hers: "0.1.95", setup: "stops" },
  { host: "0.9.9", hers: "0.10.0", setup: "goes ahead" },
  { host: "0.10.0", hers: "0.9.9", setup: "stops" },
  { host: "1.0.0", hers: "0.10.0", setup: "stops" },
  { host: "0.1.200-beta.2", hers: "0.1.200-beta.10", setup: "goes ahead" },
  { host: "0.1.200-beta.10", hers: "0.1.200-beta.2", setup: "stops" },
  { host: "0.1.200-rc.1", hers: "0.1.200-beta.10", setup: "stops" },
  { host: "0.1.200-beta.1", hers: "0.1.200", setup: "goes ahead" },
  { host: "0.1.200", hers: "0.1.200-beta.1", setup: "stops" },
  { host: "0.1.199", andLaterCommits: true, hers: "0.1.199", setup: "stops" },
  { host: "0.1.199", andLaterCommits: true, hers: "0.1.200", setup: "goes ahead" },
  { host: "not recorded", hers: "0.1.200", setup: "stops" },
  { host: "latest", hers: "0.1.200", setup: "stops" },
];
