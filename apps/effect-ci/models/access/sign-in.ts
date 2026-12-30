// Plays who may sign in: the real `ci setup` and the host's real deploy of its Access application (cloudflare.ts plays Cloudflare).
import type { People, ruleOnCloudflare, SignIn } from "../../domain/access/scenes.ts";
import { account, cloudflare, membersLogin, pin } from "./cloudflare.ts";

type After = Parameters<typeof cloudflare>[0];
const email = (person: string) => `${person.toLowerCase()}@example.invalid`;
const named = (people: ReadonlyArray<string>) => people.flatMap(person => ["--email", email(person)]);
const asRule = (person: string, of = account) => person === "the members" ? { cloudflare_account_member: { account_id: of } } : { email: { email: email(person) } };
const same = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right);
/** Setup says so when it stops. */
const stopped = (error: Error) => { if (!/Nothing (else )?was changed\./.test(error.message)) throw error; return "it stops, and nothing changes" as const; };

/** Also when nothing but the list was changed on Cloudflare: then a deploy may think that it has nothing to do. */
export const letsIn = async (t: After, scene: SignIn) => {
  const ends = [await plays(t, scene, true), ...(scene.onCloudflare ? [await plays(t, scene, false)] : [])];
  return same(ends[0], ends[ends.length - 1]) ? ends[0] : ends;
};
const plays = async (t: After, { before, onCloudflare, whileItRuns, runs, flag, emails = [], loginForMembers }: SignIn, renamed: boolean) => {
  const { fake, ci, deploy, dashboard } = cloudflare(t, before !== "a new host");
  const people = () => (fake.app?.policies[0].include ?? []).map((rule: object) => ["the members", "Ada", "Bob", "Cid"].find(person => same(rule, asRule(person))) ?? JSON.stringify(rule)).sort() as People;
  const changes = (what: NonNullable<SignIn["onCloudflare"]>) => dashboard((policy, app) => {
    const rule = asRule("adds" in what ? what.adds : what.removes);
    policy.include = [...policy.include.filter((other: object) => !same(other, rule)), ...("adds" in what ? [rule] : [])];
    // Then a deploy has something to write, whatever it thinks of the list.
    if (renamed) app.name = "My CI";
  });
  fake.logins = [membersLogin, pin];
  if (before !== "a new host") await ci([before.includes("the members") ? "--members" : "--no-members", ...named(before.filter(person => person !== "the members"))]);
  if (loginForMembers) fake.logins = [pin];
  const known = { ...process.env };
  if (onCloudflare) changes(onCloudflare);
  const kept = JSON.stringify([fake.app, fake.logins]);
  const options = { ...(whileItRuns ? { during: () => changes(whileItRuns) } : {}), ...(loginForMembers && loginForMembers !== "nobody is there to ask" ? { answer: loginForMembers === "Ada says yes" } : {}) };
  if (whileItRuns) dashboard((_, app) => { app.name = "My CI"; });
  if (runs === "the host deploys itself") process.env.EFFECT_CI_OPERATORS_CHOSEN = "", process.env.EFFECT_CI_OPERATOR_EMAILS = known.EFFECT_CI_OPERATOR_EMAILS;
  const end = await (runs === "the host deploys itself" ? deploy(options) : ci([...(flag ? [flag] : []), ...named(emails)], options)).then(() => undefined, stopped);
  return end && kept === JSON.stringify([fake.app, fake.logins]) ? end : people();
};

type Row = (typeof ruleOnCloudflare)[number]; type Rule = Row["rule"];
const key = { allowed_authenticators: ["security_key"], mfa_disabled: false };
/** How Cloudflare writes each rule, and what setup says about the first list. */
const rules: Readonly<Record<Rule, readonly [set: (policy: any, app: any) => void, says?: string]>> = {
  "everybody at a company": [policy => policy.include.push({ email_domain: { domain: "example.invalid" } }), "has rules other than emails"],
  "only with a second factor": [policy => { policy.require = [{ auth_method: { auth_method: "mfa" } }]; }, "has rules other than emails"],
  "everybody but Bob": [policy => { policy.exclude = [asRule("Bob")]; }, "has rules other than emails"],
  "only after an approval": [policy => { policy.approval_required = true; }, "requires approval"],
  "only in an isolated browser": [policy => { policy.isolation_required = true; }, "requires an isolated browser"],
  "only with a reason": [policy => { policy.purpose_justification_required = true; }, "asks for a reason"],
  "every program with a token": [(_, app) => { app.policies[1].include = [{ any_valid_service_token: {} }]; }, '"agents" has rules other than emails'],
  "a second list, open to everyone": [(_, app) => app.policies.push({ id: "extra", name: "everyone", decision: "bypass", include: [{ everyone: {} }] }), '"everyone" has rules other than emails'],
  "the members of another account": [policy => policy.include.push(asRule("the members", "f".repeat(32))), "has rules other than emails and this account's members"],
  "a security key, for these people only": [policy => { policy.mfa_config = key; }, "has its own MFA settings"],
  "how long a sign-in lasts": [(policy, app) => { policy.session_duration = "30m"; app.policies[1].session_duration = "2h"; }],
  "a security key, for the whole host": [(_, app) => { app.mfa_config = key; }],
};
/** What becomes of a rule when Ada runs a setup that has something to write, and when it is set while that setup runs. */
export const becomesOf = async (t: After, rule: Rule): Promise<Omit<Row, "rule">> => {
  const { ci, dashboard, fake } = cloudflare(t), [set, says] = rules[rule], everyone = named(["Ada", "Bob"]);
  const all = () => JSON.stringify([fake.app.policies, fake.app.mfa_config]);
  const lasting = () => JSON.stringify([fake.app.policies.map((policy: any) => policy.session_duration), fake.app.mfa_config]);
  const stops = async (flags: ReadonlyArray<string>, during?: () => void) => {
    // So that it has something to write. Not when Ada names everyone: that has to be enough.
    dashboard((_, app) => { app.name = flags === everyone && !during ? "effect-ci" : "My CI"; });
    const before = all(), why = await ci(flags, during ? { during } : {}).then(() => undefined, (error: Error) => error.message);
    if (why !== undefined && (fake.writes || (during ? !why.includes("changed during this deploy") : !why.includes(says!) || !why.includes("Nothing was changed.") || before !== all()))) throw Error(why);
    return why !== undefined;
  };
  fake.logins = [membersLogin, pin];
  await ci(everyone);
  const plain = all(), started = lasting(), clean = fake.app;
  for (const flags of says?.includes("MFA") ? [[], everyone] : says ? [[]] : []) {
    fake.app = clean;
    if (!await stops(flags, () => dashboard(set))) throw Error("it went on, though the rule was set while it ran");
  }
  if (!says) dashboard(set);
  const ruled = lasting();
  if (await stops([])) return await stops(everyone) ? { ciSetup: "it stops", namingEveryone: "it stops" } : plain === all() ? { ciSetup: "it stops", namingEveryone: "it goes" } : Promise.reject(Error(all()));
  // Also when the people change.
  await ci(named(["Cid"]));
  return !says && ruled !== started && ruled === lasting() ? { ciSetup: "it stays", namingEveryone: "it stays" } : Promise.reject(Error(all()));
};
