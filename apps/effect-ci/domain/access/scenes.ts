// Who gets in, and which check gets which secret. People own this folder. Every line is played on the host's real code.
//
//   a placeholder   what a check is handed instead of a secret: a word that is worth nothing. The host puts the real value in its
//                   place on the way out, and only on the way to where the secret may go (`ci secrets set NPM_TOKEN --host …`)
//   Access          Cloudflare's sign-in, in front of the host. Its rules can be changed there too, not only by `ci setup`
//
// Not in here: who may say yes to a deploy (../approvals), what counts as landed (../landing), and the texts people read.
// Also not: files a step wrote with a secret are never kept for a later run (packages/cli/src/secret-in-cache.test.ts).
// Known gaps: the steps of one check are the same user on one machine, so one can still read what another one's process holds. Every
// project on a host can ask for every secret of that host. On a laptop, a step before or beside the one with `CI.secret` still has the variable.

// ── Who may sign in ─────────────────────────────────────────────────────────

/** "the members": everyone in the Cloudflare account, as it is at each sign-in. */
export type People = ReadonlyArray<"the members" | "Ada" | "Bob" | "Cid">;
type SignIn = {
  readonly name: string;
  readonly before: "a new host" | People;
  /** Somebody changes the list on Cloudflare: before Ada's setup, or while it runs. */
  readonly onCloudflare?: `${"adds" | "removes"} ${People[number]}`;
  readonly whileItRuns?: `removes ${People[number]}`;
  /** What Ada runs. Or the host deploys itself, with the list of people from its last deploy. */
  readonly runs: `ci setup${string}` | "the host deploys itself";
  /** The members need a login that the account doesn't have yet. Setup asks Ada to add it. */
  readonly loginForMembers?: "Ada says yes" | "Ada says no" | "nobody is there to ask";
  readonly after: People | "it stops, and nothing changes";
};
export const signIn: ReadonlyArray<SignIn> = [
  { name: "A new host lets in the account's members, and whoever sets it up", before: "a new host", runs: "ci setup", after: ["the members", "Ada"] },
  { name: "… or only whoever sets it up", before: "a new host", runs: "ci setup --no-members", after: ["Ada"] },
  { name: "… or only the people named", before: "a new host", runs: "ci setup --no-members --email Bob --email Cid", after: ["Bob", "Cid"] },
  { name: "… or somebody else beside the members", before: "a new host", runs: "ci setup --email Bob", after: ["the members", "Bob", "Ada"] },
  { name: "The login that members need is added after a yes", before: "a new host", runs: "ci setup", loginForMembers: "Ada says yes", after: ["the members", "Ada"] },
  { name: "… without a yes, a new host is hers alone", before: "a new host", runs: "ci setup", loginForMembers: "Ada says no", after: ["Ada"] },
  { name: "… also when nobody can be asked", before: "a new host", runs: "ci setup", loginForMembers: "nobody is there to ask", after: ["Ada"] },
  { name: "… and asked for outright, it stops", before: ["Ada"], runs: "ci setup --members", loginForMembers: "Ada says no", after: "it stops, and nothing changes" },

  { name: "An update changes nobody", before: ["Ada", "Bob"], runs: "ci setup", after: ["Ada", "Bob"] },
  { name: "… not even whoever runs it", before: ["Bob", "Cid"], runs: "ci setup", after: ["Bob", "Cid"] },
  { name: "Members come only when asked for", before: ["Ada"], runs: "ci setup --members", after: ["the members", "Ada"] },
  { name: "… and go only when asked for", before: ["the members", "Ada"], runs: "ci setup --no-members", after: ["Ada"] },
  { name: "… and come back when asked for", before: ["the members", "Ada"], onCloudflare: "removes the members", runs: "ci setup --members", after: ["the members", "Ada"] },
  { name: "Naming people names everyone", before: ["Ada", "Bob"], runs: "ci setup --email Bob --email Cid", after: ["Bob", "Cid"] },
  { name: "… but the members stay, and so does whoever runs it", before: ["the members", "Ada"], runs: "ci setup --email Bob", after: ["the members", "Bob", "Ada"] },

  { name: "Whoever was added on Cloudflare stays", before: ["Ada"], onCloudflare: "adds Bob", runs: "ci setup", after: ["Ada", "Bob"] },
  { name: "… also when the host deploys itself", before: ["Ada"], onCloudflare: "adds Bob", runs: "the host deploys itself", after: ["Ada", "Bob"] },
  { name: "… until somebody names everyone", before: ["Ada"], onCloudflare: "adds Bob", runs: "ci setup --email Ada", after: ["Ada"] },
  { name: "Whoever was removed on Cloudflare stays out", before: ["Ada", "Bob"], onCloudflare: "removes Bob", runs: "ci setup", after: ["Ada"] },
  { name: "… also when the host still has them on its list", before: ["Ada", "Bob"], onCloudflare: "removes Bob", runs: "the host deploys itself", after: ["Ada"] },
  { name: "… also when it happens while a setup runs", before: ["Ada", "Bob"], whileItRuns: "removes Bob", runs: "ci setup", after: ["Ada"] },
  { name: "… and so do the members", before: ["the members", "Ada"], whileItRuns: "removes the members", runs: "ci setup", after: ["Ada"] },
];

/** Somebody sets one of these on Cloudflare. */
export const ruleOnCloudflare = {
  // Setup can't write it again, so it stops and changes nothing. With `--email`, Ada names everyone, and the rule goes.
  "it stops": ["everybody at a company", "only with a second factor", "everybody but Bob", "only after an approval", "only in an isolated browser", "only with a reason",
    "every program with a token", "a second list, open to everyone", "the members of another account"],
  "it stops, also with --email": ["a security key, for these people only"],
  "it stays": ["how long a sign-in lasts", "a security key, for the whole host"],
} as const;

// ── What they may do ────────────────────────────────────────────────────────

export type Visitor = "Ada, who signed in" | "an agent, with the host's agent token" | "a program, with the host API token"
  // Nobody below is ever let in, whatever they try.
  | "a stranger" | "somebody who only says they are Ada" | "somebody with a sign-in they made themselves" | "somebody who signed in to another host"
  | "somebody whose sign-in has ended" | "a check, with the token it deploys with";
export type Tries = "push" | "clone" | "browse the code" | "start a run" | "follow a run" | "open a check's machine with ci ssh"
  | "press Approve on a run's page" | "read the names of the secrets" | "see what the host costs";
const everyoneWithASignIn = ["Ada, who signed in", "an agent, with the host's agent token", "a program, with the host API token"] as const;
/** Whoever isn't listed is refused. */
export const may: Readonly<Record<Tries, ReadonlyArray<Visitor>>> = {
  "push": everyoneWithASignIn, "clone": everyoneWithASignIn, "browse the code": everyoneWithASignIn,
  "start a run": everyoneWithASignIn, "follow a run": everyoneWithASignIn, "open a check's machine with ci ssh": everyoneWithASignIn,
  "read the names of the secrets": ["Ada, who signed in", "an agent, with the host's agent token"],
  "see what the host costs": ["Ada, who signed in", "an agent, with the host's agent token"],
  "press Approve on a run's page": ["Ada, who signed in"],
};

/** Whose machine `ci ssh` opens, once the check failed. A person reads and types there, so what ships is never open. */
export const opens: Readonly<Record<string, "yes" | "only after another yes" | "never">> = {
  "a check": "yes",
  "a check that asks for NPM_TOKEN": "only after another yes",
  "a check that asks for CLOUDFLARE_API_TOKEN": "never",
  "a check that asks for HOST_DEPLOY_TOKEN": "never",
  "a check that waits for an approval": "never",
};

// ── Which check gets which secret ───────────────────────────────────────────

/** Where each stored secret may go. HOST_… is what the host deploys itself with, and Cloudflare's token is made for each deploy. */
export const secrets = { NPM_TOKEN: ["registry.npmjs.org"], SENTRY_TOKEN: ["sentry.io", "eu.sentry.io"], SLACK_BOT_TOKEN: ["slack.com"] };
export type Gets = "nothing" | "a placeholder" | "the real value" | "its step fails";
/** What a check finds when it asks, by what it is a check of. */
export const checks = ["a branch", "a change in line for main", "main, pushed around the host", "main, once it landed"] as const;
export const columns = { given: checks } as const;
export const given: Readonly<Record<string, readonly [Gets, Gets, Gets, Gets]>> = {
  "NPM_TOKEN":                                        ["a placeholder", "a placeholder", "a placeholder", "a placeholder"],
  "CLOUDFLARE_API_TOKEN":                             ["its step fails", "its step fails", "its step fails", "a placeholder"],
  "HOST_DEPLOY_TOKEN":                                ["its step fails", "its step fails", "its step fails", "the real value"],
  "HOST_DEPLOY_TOKEN, only if it's set":              ["its step fails", "its step fails", "its step fails", "the real value"],
  "SLACK_BOT_TOKEN, which only the host uses":        ["its step fails", "its step fails", "its step fails", "its step fails"],
  "DOCKER_TOKEN, stored without a host it may go to": ["its step fails", "its step fails", "its step fails", "its step fails"],
  "GITHUB_TOKEN, which nobody set":                   ["its step fails", "its step fails", "its step fails", "its step fails"],
  "GITHUB_TOKEN, which nobody set, only if it's set": ["nothing", "nothing", "nothing", "nothing"],
  "nothing, beside a check that asks for NPM_TOKEN":  ["nothing", "nothing", "nothing", "nothing"],
};

/** Inside one check that asks for NPM_TOKEN: what is among a command's own variables. */
export const inOneCheck: Readonly<Record<string, Gets>> = {
  "the step that asks, before it does": "nothing",
  "the step that asks, from then on": "a placeholder",
  "a step before it": "nothing",
  "a step beside it": "nothing",
  "a step after it": "nothing",
};

/** A check sends on what it has. What arrives? */
type Arrives = "the real value" | "the placeholder";
export const arrives: Readonly<Record<string, Readonly<Record<string, Arrives>>>> = {
  "a check that asked for NPM_TOKEN": {
    "in a header, to https://registry.npmjs.org": "the real value",
    "as Git's password, to https://registry.npmjs.org": "the real value",
    "in the address, to https://registry.npmjs.org": "the real value",
    "in the body, to https://registry.npmjs.org": "the placeholder",
    "in a header, to http://registry.npmjs.org": "the placeholder",
    "in a header, to https://registry.npmjs.org:8443": "the placeholder",
    "in a header, to https://registry.npmjs.org.evil.example": "the placeholder",
    "in a header, to https://sentry.io": "the placeholder",
    "in a header, to https://api.cloudflare.com": "the placeholder",
    "in the address, to https://registry.npmjs.org, which sends it on to https://evil.example": "the placeholder",
  },
  "a check that asked for SENTRY_TOKEN": {
    "in a header, to https://sentry.io": "the real value",
    "in a header, to https://eu.sentry.io": "the real value",
    "in a header, to https://us.sentry.io": "the placeholder",
  },
  "a check that asked for CLOUDFLARE_API_TOKEN": {
    "in a header, to https://api.cloudflare.com": "the real value",
    "in a header, to https://registry.npmjs.org": "the placeholder",
    "in a header, to https://evil.example": "the placeholder",
  },
  "a check that asked for nothing, and guessed the placeholder of NPM_TOKEN": { "in a header, to https://registry.npmjs.org": "the placeholder" },
  "a machine that ci ssh opened, once it had NPM_TOKEN": { "in a header, to https://registry.npmjs.org": "the placeholder" },
};

// ── To which host ───────────────────────────────────────────────────────────

/** Ada works on two projects, each with a host of its own, and signed in to the other one's last. Where do this project's commands go? */
export const goesTo: Readonly<Record<string, "its own host" | "no host" | "the host that was named">> = {
  "a project that was set up on its host": "its own host",
  "a project that was cloned from its host": "its own host",
  "a project without a host": "no host",
  "a project whose host is gone": "no host",
  "a project on its host, after the other project's host is gone": "its own host",
  "a project on its host, set up on the other one too": "its own host",
  "a project on its host, with another one named": "the host that was named",
};
