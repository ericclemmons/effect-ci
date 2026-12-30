// Who gets in, and which check gets which secret. People own this folder. Every row is played on the host's real code.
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

type Person = "Ada" | "Bob" | "Cid";
/** "the members": everyone in the Cloudflare account, as it is at each sign-in. */
type Member = "the members" | Person;
export type People = ReadonlyArray<Member>;
interface Setup {
  /** What Ada runs. */
  readonly runs: "ci setup";
  readonly flag?: "--members" | "--no-members";
  /** An `--email` for each. */
  readonly emails?: ReadonlyArray<Person>;
  /** The members need a login that the account doesn't have yet. Setup asks Ada to add it. */
  readonly loginForMembers?: "Ada says yes" | "Ada says no" | "nobody is there to ask";
}
/** With the list of people from its last deploy. */
interface DeploysItself { readonly runs: "the host deploys itself"; readonly flag?: never; readonly emails?: never; readonly loginForMembers?: never }
export type SignIn = (Setup | DeploysItself) & {
  readonly name: string;
  readonly before: "a new host" | People;
  /** Somebody changes the list on Cloudflare: before that, or while it runs. */
  readonly onCloudflare?: { readonly adds: Member } | { readonly removes: Member };
  readonly whileItRuns?: { readonly removes: Member };
  readonly after: People | "it stops, and nothing changes";
};
export const signIn: ReadonlyArray<SignIn> = [
  { name: "A new host lets in the account's members, and whoever sets it up", before: "a new host", runs: "ci setup", after: ["the members", "Ada"] },
  { name: "… or only whoever sets it up", before: "a new host", runs: "ci setup", flag: "--no-members", after: ["Ada"] },
  { name: "… or only the people named", before: "a new host", runs: "ci setup", flag: "--no-members", emails: ["Bob", "Cid"], after: ["Bob", "Cid"] },
  { name: "… or somebody else beside the members", before: "a new host", runs: "ci setup", emails: ["Bob"], after: ["the members", "Bob", "Ada"] },
  { name: "The login that members need is added after a yes", before: "a new host", runs: "ci setup", loginForMembers: "Ada says yes", after: ["the members", "Ada"] },
  { name: "… without a yes, a new host is hers alone", before: "a new host", runs: "ci setup", loginForMembers: "Ada says no", after: ["Ada"] },
  { name: "… also when nobody can be asked", before: "a new host", runs: "ci setup", loginForMembers: "nobody is there to ask", after: ["Ada"] },
  { name: "… and asked for outright, it stops", before: ["Ada"], runs: "ci setup", flag: "--members", loginForMembers: "Ada says no", after: "it stops, and nothing changes" },

  { name: "An update changes nobody", before: ["Ada", "Bob"], runs: "ci setup", after: ["Ada", "Bob"] },
  { name: "… not even whoever runs it", before: ["Bob", "Cid"], runs: "ci setup", after: ["Bob", "Cid"] },
  { name: "Members come only when asked for", before: ["Ada"], runs: "ci setup", flag: "--members", after: ["the members", "Ada"] },
  { name: "… and go only when asked for", before: ["the members", "Ada"], runs: "ci setup", flag: "--no-members", after: ["Ada"] },
  { name: "… and come back when asked for", before: ["the members", "Ada"], onCloudflare: { removes: "the members" }, runs: "ci setup", flag: "--members", after: ["the members", "Ada"] },
  { name: "Naming people names everyone", before: ["Ada", "Bob"], runs: "ci setup", emails: ["Bob", "Cid"], after: ["Bob", "Cid"] },
  { name: "… but the members stay, and so does whoever runs it", before: ["the members", "Ada"], runs: "ci setup", emails: ["Bob"], after: ["the members", "Bob", "Ada"] },

  { name: "Whoever was added on Cloudflare stays", before: ["Ada"], onCloudflare: { adds: "Bob" }, runs: "ci setup", after: ["Ada", "Bob"] },
  { name: "… also when the host deploys itself", before: ["Ada"], onCloudflare: { adds: "Bob" }, runs: "the host deploys itself", after: ["Ada", "Bob"] },
  { name: "… until somebody names everyone", before: ["Ada"], onCloudflare: { adds: "Bob" }, runs: "ci setup", emails: ["Ada"], after: ["Ada"] },
  { name: "Whoever was removed on Cloudflare stays out", before: ["Ada", "Bob"], onCloudflare: { removes: "Bob" }, runs: "ci setup", after: ["Ada"] },
  { name: "… also when the host still has them on its list", before: ["Ada", "Bob"], onCloudflare: { removes: "Bob" }, runs: "the host deploys itself", after: ["Ada"] },
  { name: "… also when it happens while a setup runs", before: ["Ada", "Bob"], whileItRuns: { removes: "Bob" }, runs: "ci setup", after: ["Ada"] },
  { name: "… and so do the members", before: ["the members", "Ada"], whileItRuns: { removes: "the members" }, runs: "ci setup", after: ["Ada"] },
];

interface RuleOnCloudflare {
  readonly rule: "everybody at a company" | "only with a second factor" | "everybody but Bob" | "only after an approval" | "only in an isolated browser" | "only with a reason"
    | "every program with a token" | "a second list, open to everyone" | "the members of another account" | "a security key, for these people only" | "how long a sign-in lasts" | "a security key, for the whole host";
  /** "it stops": setup can't write the rule again, so it changes nothing. */
  readonly ciSetup: "it stops" | "it stays";
  /** With `--email`, Ada names everyone. */
  readonly namingEveryone: "it goes" | "it stops" | "it stays";
}
/** Somebody sets one of these on Cloudflare. What becomes of it when Ada runs `ci setup`, and when she names everyone? */
export const ruleOnCloudflare: ReadonlyArray<RuleOnCloudflare> = [
  { rule: "everybody at a company", ciSetup: "it stops", namingEveryone: "it goes" },
  { rule: "only with a second factor", ciSetup: "it stops", namingEveryone: "it goes" },
  { rule: "everybody but Bob", ciSetup: "it stops", namingEveryone: "it goes" },
  { rule: "only after an approval", ciSetup: "it stops", namingEveryone: "it goes" },
  { rule: "only in an isolated browser", ciSetup: "it stops", namingEveryone: "it goes" },
  { rule: "only with a reason", ciSetup: "it stops", namingEveryone: "it goes" },
  { rule: "every program with a token", ciSetup: "it stops", namingEveryone: "it goes" },
  { rule: "a second list, open to everyone", ciSetup: "it stops", namingEveryone: "it goes" },
  { rule: "the members of another account", ciSetup: "it stops", namingEveryone: "it goes" },
  { rule: "a security key, for these people only", ciSetup: "it stops", namingEveryone: "it stops" },
  { rule: "how long a sign-in lasts", ciSetup: "it stays", namingEveryone: "it stays" },
  { rule: "a security key, for the whole host", ciSetup: "it stays", namingEveryone: "it stays" },
];

// ── What they may do ────────────────────────────────────────────────────────

type SignedIn = "Ada, who signed in" | "an agent, with the host's agent token" | "a program, with the host API token";
/** Never let in, whatever they try. */
type Stranger = "a stranger" | "somebody who only says they are Ada" | "somebody with a sign-in they made themselves" | "somebody who signed in to another host"
  | "somebody whose sign-in has ended" | "a check, with the token it deploys with";
export type Visitor = SignedIn | Stranger;
export type Tries = "push" | "clone" | "browse the code" | "start a run" | "follow a run" | "open a check's machine with ci ssh"
  | "press Approve on a run's page" | "read the names of the secrets" | "see what the host costs";
const everyoneWithASignIn = ["Ada, who signed in", "an agent, with the host's agent token", "a program, with the host API token"] as const;
/** Whoever isn't listed is refused. */
export const may: Readonly<Record<Tries, ReadonlyArray<SignedIn>>> = {
  "push": everyoneWithASignIn,
  "clone": everyoneWithASignIn,
  "browse the code": everyoneWithASignIn,
  "start a run": everyoneWithASignIn,
  "follow a run": everyoneWithASignIn,
  "open a check's machine with ci ssh": everyoneWithASignIn,
  "read the names of the secrets": ["Ada, who signed in", "an agent, with the host's agent token"],
  "see what the host costs": ["Ada, who signed in", "an agent, with the host's agent token"],
  "press Approve on a run's page": ["Ada, who signed in"],
};

// ── Which check gets which secret ───────────────────────────────────────────

export type Kept = { readonly mayGoTo: ReadonlyArray<string>; readonly onlyForTheHost?: true }
  | "stored without a host it may go to" | "what the host deploys itself with" | "made for each deploy" | "nobody set it";
/** Every secret, and where it may go. */
export const secrets = {
  NPM_TOKEN: { mayGoTo: ["registry.npmjs.org"] },
  SENTRY_TOKEN: { mayGoTo: ["sentry.io", "eu.sentry.io"] },
  SLACK_BOT_TOKEN: { mayGoTo: ["slack.com"], onlyForTheHost: true },
  DOCKER_TOKEN: "stored without a host it may go to",
  HOST_DEPLOY_TOKEN: "what the host deploys itself with",
  CLOUDFLARE_API_TOKEN: "made for each deploy",
  GITHUB_TOKEN: "nobody set it",
} as const satisfies Readonly<Record<string, Kept>>;
export type Secret = keyof typeof secrets;

export type Gets = "nothing" | "a placeholder" | "the real value" | "its step fails";
/** What a check finds when it asks, by what it is a check of. */
export interface Finds {
  readonly aBranch: Gets;
  readonly aChangeInLineForMain: Gets;
  readonly mainPushedAroundTheHost: Gets;
  readonly mainOnceItLanded: Gets;
}
export type Asks = { readonly asksFor: Secret; readonly onlyIfSet?: true }
  // It runs beside a check that asks for this one.
  | { readonly asksFor: "nothing"; readonly besideOneThatAsksFor: Secret };
export const given: ReadonlyArray<Asks & Finds> = [
  { asksFor: "NPM_TOKEN",
    aBranch: "a placeholder", aChangeInLineForMain: "a placeholder", mainPushedAroundTheHost: "a placeholder", mainOnceItLanded: "a placeholder" },
  { asksFor: "CLOUDFLARE_API_TOKEN",
    aBranch: "its step fails", aChangeInLineForMain: "its step fails", mainPushedAroundTheHost: "its step fails", mainOnceItLanded: "a placeholder" },
  { asksFor: "HOST_DEPLOY_TOKEN",
    aBranch: "its step fails", aChangeInLineForMain: "its step fails", mainPushedAroundTheHost: "its step fails", mainOnceItLanded: "the real value" },
  { asksFor: "HOST_DEPLOY_TOKEN", onlyIfSet: true,
    aBranch: "its step fails", aChangeInLineForMain: "its step fails", mainPushedAroundTheHost: "its step fails", mainOnceItLanded: "the real value" },
  { asksFor: "SLACK_BOT_TOKEN",
    aBranch: "its step fails", aChangeInLineForMain: "its step fails", mainPushedAroundTheHost: "its step fails", mainOnceItLanded: "its step fails" },
  { asksFor: "DOCKER_TOKEN",
    aBranch: "its step fails", aChangeInLineForMain: "its step fails", mainPushedAroundTheHost: "its step fails", mainOnceItLanded: "its step fails" },
  { asksFor: "GITHUB_TOKEN",
    aBranch: "its step fails", aChangeInLineForMain: "its step fails", mainPushedAroundTheHost: "its step fails", mainOnceItLanded: "its step fails" },
  { asksFor: "GITHUB_TOKEN", onlyIfSet: true,
    aBranch: "nothing", aChangeInLineForMain: "nothing", mainPushedAroundTheHost: "nothing", mainOnceItLanded: "nothing" },
  { asksFor: "nothing", besideOneThatAsksFor: "NPM_TOKEN",
    aBranch: "nothing", aChangeInLineForMain: "nothing", mainPushedAroundTheHost: "nothing", mainOnceItLanded: "nothing" },
];

/** Inside one check that asks for NPM_TOKEN: what is among a command's own variables. */
export const inOneCheck: Readonly<Record<"the step that asks, before it does" | "the step that asks, from then on" | "a step before it" | "a step beside it" | "a step after it", Gets>> = {
  "the step that asks, before it does": "nothing",
  "the step that asks, from then on": "a placeholder",
  "a step before it": "nothing",
  "a step beside it": "nothing",
  "a step after it": "nothing",
};

export interface Sends {
  readonly secret: Secret;
  readonly from: "a check that asked for it" | "a check that asked for nothing, and guessed its placeholder" | "a machine that ci ssh opened, once it had it";
  readonly in: "a header" | "Git's password" | "the address" | "the body";
  readonly to: string;
  /** Whoever is there answers with another address, and the request goes there next. */
  readonly whichSendsItOnTo?: string;
  /** At the last one. */
  readonly arrives: "the real value" | "the placeholder";
}
/** Somebody sends on what they have. What arrives? */
export const arrives: ReadonlyArray<Sends> = [
  { secret: "NPM_TOKEN", from: "a check that asked for it", in: "a header", to: "https://registry.npmjs.org", arrives: "the real value" },
  { secret: "NPM_TOKEN", from: "a check that asked for it", in: "Git's password", to: "https://registry.npmjs.org", arrives: "the real value" },
  { secret: "NPM_TOKEN", from: "a check that asked for it", in: "the address", to: "https://registry.npmjs.org", arrives: "the real value" },
  { secret: "NPM_TOKEN", from: "a check that asked for it", in: "the body", to: "https://registry.npmjs.org", arrives: "the placeholder" },
  { secret: "NPM_TOKEN", from: "a check that asked for it", in: "a header", to: "http://registry.npmjs.org", arrives: "the placeholder" },
  { secret: "NPM_TOKEN", from: "a check that asked for it", in: "a header", to: "https://registry.npmjs.org:8443", arrives: "the placeholder" },
  { secret: "NPM_TOKEN", from: "a check that asked for it", in: "a header", to: "https://registry.npmjs.org.evil.example", arrives: "the placeholder" },
  { secret: "NPM_TOKEN", from: "a check that asked for it", in: "a header", to: "https://sentry.io", arrives: "the placeholder" },
  { secret: "NPM_TOKEN", from: "a check that asked for it", in: "a header", to: "https://api.cloudflare.com", arrives: "the placeholder" },
  { secret: "NPM_TOKEN", from: "a check that asked for it", in: "the address", to: "https://registry.npmjs.org", whichSendsItOnTo: "https://evil.example", arrives: "the placeholder" },
  { secret: "SENTRY_TOKEN", from: "a check that asked for it", in: "a header", to: "https://sentry.io", arrives: "the real value" },
  { secret: "SENTRY_TOKEN", from: "a check that asked for it", in: "a header", to: "https://eu.sentry.io", arrives: "the real value" },
  { secret: "SENTRY_TOKEN", from: "a check that asked for it", in: "a header", to: "https://us.sentry.io", arrives: "the placeholder" },
  { secret: "CLOUDFLARE_API_TOKEN", from: "a check that asked for it", in: "a header", to: "https://api.cloudflare.com", arrives: "the real value" },
  { secret: "CLOUDFLARE_API_TOKEN", from: "a check that asked for it", in: "a header", to: "https://registry.npmjs.org", arrives: "the placeholder" },
  { secret: "CLOUDFLARE_API_TOKEN", from: "a check that asked for it", in: "a header", to: "https://evil.example", arrives: "the placeholder" },
  { secret: "NPM_TOKEN", from: "a check that asked for nothing, and guessed its placeholder", in: "a header", to: "https://registry.npmjs.org", arrives: "the placeholder" },
  { secret: "NPM_TOKEN", from: "a machine that ci ssh opened, once it had it", in: "a header", to: "https://registry.npmjs.org", arrives: "the placeholder" },
];

export type Machine = { readonly asksFor: Secret | "nothing" } | { readonly waitsFor: "an approval" };
/** Whose machine `ci ssh` opens, once the check failed. A person reads and types there, so what ships is never open. */
export const opens: ReadonlyArray<Machine & { readonly ciSshOpensIt: "yes" | "only after another yes" | "never" }> = [
  { asksFor: "nothing", ciSshOpensIt: "yes" },
  { asksFor: "NPM_TOKEN", ciSshOpensIt: "only after another yes" },
  { asksFor: "CLOUDFLARE_API_TOKEN", ciSshOpensIt: "never" },
  { asksFor: "HOST_DEPLOY_TOKEN", ciSshOpensIt: "never" },
  { waitsFor: "an approval", ciSshOpensIt: "never" },
];

// ── To which host ───────────────────────────────────────────────────────────

export interface Project {
  readonly project: "was set up on its host" | "was cloned from its host" | "has no host";
  readonly then?: "its host is gone" | "the other project's host is gone" | "it is set up on the other host too" | "another host is named";
}
/** Ada works on two projects, each with a host of its own, and signed in to the other one's last. Where do this project's commands go? */
export const goesTo: ReadonlyArray<Project & { readonly commandsGoTo: "its own host" | "no host" | "the host that was named" }> = [
  { project: "was set up on its host", commandsGoTo: "its own host" },
  { project: "was cloned from its host", commandsGoTo: "its own host" },
  { project: "has no host", commandsGoTo: "no host" },
  { project: "was set up on its host", then: "its host is gone", commandsGoTo: "no host" },
  { project: "was set up on its host", then: "the other project's host is gone", commandsGoTo: "its own host" },
  { project: "was set up on its host", then: "it is set up on the other host too", commandsGoTo: "its own host" },
  { project: "was set up on its host", then: "another host is named", commandsGoTo: "the host that was named" },
];

/** The answers, which ../../models/page.ts draws as columns. */
export const columns = {
  ruleOnCloudflare: ["ciSetup", "namingEveryone"], given: ["aBranch", "aChangeInLineForMain", "mainPushedAroundTheHost", "mainOnceItLanded"],
  arrives: ["arrives"], opens: ["ciSshOpensIt"], goesTo: ["commandsGoTo"],
} as const satisfies { readonly given: ReadonlyArray<keyof Finds>; readonly [table: string]: ReadonlyArray<string> };
