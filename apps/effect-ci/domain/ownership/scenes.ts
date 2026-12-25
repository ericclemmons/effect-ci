// Is this ours to change or delete? What `ci setup` and `ci teardown` do with what they find in a Cloudflare account. People own this folder.
//
// Ada works on the project shop. Its host is a handful of things on Cloudflare that all have the host's name: a Worker, a bucket, workflows, …
// Her computer keeps a record of what her setup made. A name proves nothing: anybody in the account can make something by that name.
// So a command goes on only when everything by the host's names is shown to be the host's own, and the host is this project's.
//
// Not in here: who may sign in to a host, whether what it deploys is live, and the texts people read.

/** What happened in the account before, in this order. "The host" is the one for shop. */
export type Before =
  | "Ada sets the host up" | "its checks run"                                 // they leave images, snapshots and a full cache behind
  | "Cloudflare refuses all of her setup" | "Cloudflare refuses part of her setup" | "her setup is cut off half way"
  | "her setup is cut off when the bucket has its rule"                         // days after which files go, by a name that says whose it is
  | "she tears the host down" | "Cloudflare refuses part of her teardown" | "Cloudflare refuses to delete the Worker in her teardown" | "her teardown is cut off half way"
  | "she loses her record" | "her record doesn't say in which account the host is" | "her record doesn't say for which project the host is"
  | "her record is from an old version" | "her record misses an image that an earlier version of the host used"
  | "a check still builds an image while she tears it down"
  | "she signs in to another account" | "her login may not manage API tokens"
  | "Cloudflare doesn't answer" | "Cloudflare doesn't say whether there is a bucket" | "Cloudflare doesn't say which projects use the host"
  | "somebody deletes the host by hand" | "somebody deletes its Worker by hand"
  | "a newer version of effect-ci updates the host"
  | "her project blog joins the host" | "her other project called shop joins the host"
  | "Bob sets up a host by that name" | "Bob makes a Worker by that name" | "Bob replaces the bucket by his own" | "Bob makes things with nearly that name";

export type Setup = "goes ahead" | "only with --name" | "only with --allow-older" | "stops";
export type Teardown = "removes the host" | "leaves some, and says what" | "only with --name" | "stops" | "finds nothing";
/** Everybody is in the same Cloudflare account, unless it says so. */
export type Who = "Ada" | "Ada in blog" | "Ada in another project called shop" | "Ada in a clone from a host in another account" | "Bob in a clone of shop";
/** Who types the two commands then, each for itself, and what becomes of it. `--name`: they say which host they mean. */
type Scene = { readonly name: string; readonly before: ReadonlyArray<Before> } & { readonly [who in Who]?: { readonly setup?: Setup; readonly teardown?: Teardown } };

export const scenes: ReadonlyArray<Scene> = [
  { name: "Nobody uses the name",
    before: [], Ada: { setup: "goes ahead", teardown: "finds nothing" } },
  { name: "Nobody uses the name, and her login may not make an API token for the host",
    before: ["her login may not manage API tokens"], Ada: { setup: "goes ahead" } },
  { name: "It is her host",
    before: ["Ada sets the host up", "its checks run"], Ada: { setup: "goes ahead", teardown: "removes the host" } },
  { name: "It is her host, and Bob has things with nearly its name",
    before: ["Ada sets the host up", "Bob makes things with nearly that name"], Ada: { setup: "goes ahead", teardown: "leaves some, and says what" } },

  // ── It may be somebody else's ─────────────────────────────────────────────
  { name: "Bob has a Worker by the host's name",
    before: ["Bob makes a Worker by that name"], Ada: { setup: "stops", teardown: "stops" } },
  { name: "Her host was deleted by hand, and Bob has the name now",
    before: ["Ada sets the host up", "somebody deletes the host by hand", "Bob sets up a host by that name"],
    Ada: { setup: "stops", teardown: "stops" },
    "Bob in a clone of shop": { setup: "goes ahead", teardown: "removes the host" },
  },
  { name: "… and what her record says is only half a host",
    before: ["Cloudflare refuses part of her setup", "somebody deletes the host by hand", "Bob sets up a host by that name"],
    Ada: { setup: "stops", teardown: "stops" },
  },
  { name: "… or no host at all",
    before: ["Cloudflare refuses all of her setup", "Bob sets up a host by that name"], Ada: { setup: "stops", teardown: "stops" } },
  { name: "… and has only a Worker, that is no host",
    before: ["Ada sets the host up", "somebody deletes the host by hand", "Bob makes a Worker by that name"], Ada: { setup: "stops", teardown: "stops" } },
  { name: "She has lost her record",
    before: ["Ada sets the host up", "she loses her record"], Ada: { setup: "stops", teardown: "stops" } },
  { name: "Her record doesn't say in which account the host is",
    before: ["Ada sets the host up", "her record doesn't say in which account the host is"], Ada: { teardown: "stops" } },
  { name: "She is signed in to another account than the host's",
    before: ["Ada sets the host up", "she signs in to another account"], Ada: { setup: "stops", teardown: "stops" } },
  { name: "Cloudflare doesn't answer",
    before: ["Ada sets the host up", "Cloudflare doesn't answer"], Ada: { setup: "stops", teardown: "stops" } },
  { name: "… to only one question",
    before: ["Ada sets the host up", "Cloudflare doesn't say whether there is a bucket"], Ada: { setup: "stops", teardown: "stops" } },

  // ── It may be another project's ───────────────────────────────────────────
  { name: "Others in the account of her host",
    before: ["Ada sets the host up"],
    "Ada in another project called shop": { setup: "only with --name", teardown: "only with --name" },
    "Ada in a clone from a host in another account": { setup: "only with --name", teardown: "only with --name" },
    "Bob in a clone of shop": { setup: "stops", teardown: "stops" },              // he has no record: only her computer can
  },
  { name: "Two projects on one host",
    before: ["Ada sets the host up", "her project blog joins the host"],
    Ada: { setup: "goes ahead", teardown: "only with --name" },
    "Ada in blog": { setup: "goes ahead", teardown: "only with --name" },
  },
  { name: "Two projects of one name on one host",
    before: ["Ada sets the host up", "her other project called shop joins the host"],
    "Ada in another project called shop": { setup: "goes ahead", teardown: "only with --name" },
  },
  { name: "Nobody can tell which projects are on it",
    before: ["Ada sets the host up", "Cloudflare doesn't say which projects use the host"], Ada: { setup: "goes ahead", teardown: "only with --name" } },
  { name: "Her record doesn't say for which project the host is",
    before: ["Ada sets the host up", "her record doesn't say for which project the host is"], Ada: { setup: "goes ahead", teardown: "only with --name" } },

  // ── Half made, half gone, or changed since ────────────────────────────────
  { name: "Her first setup failed half way",
    before: ["Cloudflare refuses part of her setup"],
    Ada: { setup: "goes ahead", teardown: "removes the host" },
    "Ada in another project called shop": { setup: "only with --name", teardown: "only with --name" },
  },
  { name: "Her first setup was cut off half way",
    before: ["her setup is cut off half way"], Ada: { setup: "goes ahead", teardown: "leaves some, and says what" } },
  { name: "Her first setup was cut off, and only the bucket itself says that it is hers",
    before: ["her setup is cut off when the bucket has its rule"], Ada: { setup: "goes ahead", teardown: "removes the host" } },
  { name: "A check still builds an image while she tears it down",
    before: ["Ada sets the host up", "a check still builds an image while she tears it down"], Ada: { teardown: "removes the host" } },
  { name: "Her teardown failed half way",
    before: ["Ada sets the host up", "its checks run", "Cloudflare refuses part of her teardown"], Ada: { setup: "stops", teardown: "removes the host" } },
  { name: "Her teardown was cut off half way",
    before: ["Ada sets the host up", "its checks run", "her teardown is cut off half way"], Ada: { setup: "stops", teardown: "removes the host" } },
  { name: "… and Bob has replaced the bucket that was left",
    before: ["Ada sets the host up", "its checks run", "Cloudflare refuses part of her teardown", "Bob replaces the bucket by his own"],
    Ada: { setup: "stops", teardown: "stops" },
  },
  { name: "Only its Worker was deleted by hand",
    before: ["Ada sets the host up", "somebody deletes its Worker by hand"], Ada: { setup: "stops", teardown: "removes the host" } },
  { name: "A newer version of effect-ci is on it",
    before: ["Ada sets the host up", "a newer version of effect-ci updates the host"], Ada: { setup: "only with --allow-older", teardown: "removes the host" } },
  { name: "Her login may no longer do everything that setup did",                       // it would leave out, and so delete, the host's own API token
    before: ["Ada sets the host up", "her login may not manage API tokens"],
    Ada: { setup: "stops" },
  },
  { name: "She has torn it down",
    before: ["Ada sets the host up", "its checks run", "she tears the host down"], Ada: { setup: "goes ahead", teardown: "finds nothing" } },
  { name: "She set it up long ago",
    before: ["Ada sets the host up", "her record is from an old version",
      "her record misses an image that an earlier version of the host used", "its checks run"],
    Ada: { setup: "goes ahead", teardown: "removes the host" },
  },
  { name: "She set it up long ago, and her teardown failed half way",
    before: ["Ada sets the host up", "her record is from an old version", "its checks run", "Cloudflare refuses part of her teardown"],
    Ada: { teardown: "removes the host" },
  },
  { name: "… before it got to the bucket, and Bob has replaced that",
    before: ["Ada sets the host up", "her record is from an old version", "Cloudflare refuses to delete the Worker in her teardown", "Bob replaces the bucket by his own"],
    Ada: { setup: "stops", teardown: "stops" },
  },
  { name: "She set it up long ago, and Bob has a bucket by its name",
    before: ["Ada sets the host up", "her record is from an old version", "Bob replaces the bucket by his own"], Ada: { teardown: "leaves some, and says what" } },
];

/** The things a host has only one of. When Bob has just one of these by the name that the host would use, both commands stop, and name it.
 * So too when Ada's host is there, and somebody deleted this one of it by hand before Bob made his.
 * (Only the images can't show whose they are then: they are the host's as long as its Worker is.) */
export const onlyOne = ["the Worker", "the bucket", "the Access token", "the Access application", "the Access application for Git",
  "the workflow", "the workflow for pushes", "the images"] as const;

/** Her first setup is cut off right after Cloudflare made this, so her record doesn't have it: nothing shows whose it is, except where her Worker does.
 * (When Cloudflare refuses to make it, she can always go on, with setup and with teardown.) */
export const cutOffAfter: Readonly<Record<string, { readonly setup: Setup; readonly teardown: Teardown }>> = {
  "the Access token": { setup: "stops", teardown: "stops" },
  "the Access application": { setup: "stops", teardown: "stops" },
  "the Worker": { setup: "stops", teardown: "stops" },
  "the bucket": { setup: "stops", teardown: "stops" },
  "the Containers": { setup: "goes ahead", teardown: "removes the host" },
  "the workflow": { setup: "goes ahead", teardown: "leaves some, and says what" },
  "the API token": { setup: "goes ahead", teardown: "leaves some, and says what" },   // there may be any number by one name
};

// ── The live sites her host deployed ────────────────────────────────────────
// `ci teardown --yes` stops while there is one that is the host's. She has to say what becomes of them: `--apps` or `--keep-apps`.

type Site = { readonly "--apps": "goes" | "stays"; readonly "--keep-apps": "stays" };
export const sites: Readonly<Record<string, Site>> = {
  "The host made it, and deployed it last": { "--apps": "goes", "--keep-apps": "stays" },
  "The host made it, and somebody has deployed it by hand since": { "--apps": "stays", "--keep-apps": "stays" },
  "The host made it, and nothing says which deployment was its last": { "--apps": "stays", "--keep-apps": "stays" },
  "Another host made it": { "--apps": "stays", "--keep-apps": "stays" },
  "Somebody made it, by a name that a site of hers could have": { "--apps": "stays", "--keep-apps": "stays" },
  "The host made it, and another Worker still uses it": { "--apps": "stays", "--keep-apps": "stays" },
  "The host made it after Ada was asked, so she never saw it": { "--apps": "stays", "--keep-apps": "stays" },
  "The host made it, and somebody deployed it by hand after Ada was asked, while others went": { "--apps": "stays", "--keep-apps": "stays" },
};

// ── The images on a host ────────────────────────────────────────────────────

/** `ci setup` in one project after the other. Each brings the images that its checks use, and `has` is what the host has then. */
type Update = {
  readonly in: "shop" | "blog" | "a project it doesn't name"; readonly uses: ReadonlyArray<string>; readonly has: ReadonlyArray<string>;
  readonly while?: "a check runs" | "a check waits for a yes in one of them" | "Cloudflare doesn't say what runs" | "the update itself runs in tools"
    | "only the update's own check runs, and one waits for a yes in no image";
  readonly and?: "it fails before the host has them";
};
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
    { in: "shop", uses: [], has: ["tools"], while: "a check runs" },
    { in: "shop", uses: [], has: ["tools"], while: "a check waits for a yes in one of them" },
    { in: "shop", uses: [], has: ["tools"], while: "Cloudflare doesn't say what runs" },
    { in: "shop", uses: [], has: ["tools"], while: "the update itself runs in tools" },
    { in: "shop", uses: [], has: [], while: "only the update's own check runs, and one waits for a yes in no image" },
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
    { in: "shop", uses: ["tools"], has: ["tools"], and: "it fails before the host has them" },
    { in: "shop", uses: [], has: [] },
  ] },
];

// ── Settings ────────────────────────────────────────────────────────────────

/** What she types, one after the other, and what that changes on the host. Everything else stays as it was. */
type Typed = { readonly typed: string; readonly changes: Readonly<Record<string, string | number>> };
export const settings: ReadonlyArray<{ readonly name: string; readonly commands: ReadonlyArray<Typed> }> = [
  { name: "An update changes only what it names", commands: [
    { typed: "ci setup", changes: { "budget a month": 10, "runs at once": 20, "Containers at once": 20, "size of a Container": "default",
      "deploys from main": "no" } },
    { typed: "ci setup --instance-type standard-4 --max-runs 5", changes: { "size of a Container": "standard-4", "runs at once": 5 } },
    { typed: "ci setup", changes: {} },
    { typed: "ci setup --max-runs 9", changes: { "runs at once": 9 } },
    { typed: "EFFECT_CI_MAX_CONTAINERS=40 ci setup", changes: { "Containers at once": 40 } },
    { typed: "ci setup --instance-type default", changes: { "size of a Container": "default" } },
  ] },
  { name: "What was turned off stays off", commands: [
    { typed: "ci setup --deploy-from-main --budget off", changes: { "deploys from main": "yes", "budget a month": "off" } },
    { typed: "ci setup", changes: {} },
    { typed: "ci setup --no-deploy-from-main", changes: { "deploys from main": "no" } },
    { typed: "ci setup", changes: {} },
  ] },
];

// ── Versions ────────────────────────────────────────────────────────────────

/** What is on the host, what she has, and whether `ci setup` goes ahead. With `--allow-older` it always does. */
export const versions: ReadonlyArray<readonly [onTheHost: string, hers: string, setup: "goes ahead" | "stops"]> = [
  ["0.1.200", "0.1.200", "goes ahead"], ["0.1.200", "0.1.201", "goes ahead"], ["0.1.200", "0.1.95", "stops"],
  ["0.9.9", "0.10.0", "goes ahead"], ["0.10.0", "0.9.9", "stops"], ["1.0.0", "0.10.0", "stops"],
  ["0.1.200-beta.2", "0.1.200-beta.10", "goes ahead"], ["0.1.200-beta.10", "0.1.200-beta.2", "stops"], ["0.1.200-rc.1", "0.1.200-beta.10", "stops"],
  ["0.1.200-beta.1", "0.1.200", "goes ahead"], ["0.1.200", "0.1.200-beta.1", "stops"],
  ["0.1.199 and later commits", "0.1.199", "stops"], ["0.1.199 and later commits", "0.1.200", "goes ahead"],
  ["not recorded", "0.1.200", "stops"], ["latest", "0.1.200", "stops"],
];
