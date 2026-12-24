// Who may sign in, through a real plan and apply of the host's Access application against a fake Cloudflare.
import assert from "node:assert/strict";
import test from "node:test";
import * as Alchemist from "alchemy/Alchemist";
import * as Alchemy from "alchemy";
import { SuppressMissingProviderConfig } from "alchemy/Auth/Profile";
import { inMemoryState } from "alchemy/State/InMemoryState";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Providers from "@effect-ci/alchemy-cloudflare";
import { hostAccess, HostAccessProvider } from "../host-access.ts";
import { liveHost } from "../live-settings.ts";
import { confirmOperators, keepOperators, prepareLogins, wantedPeople } from "../sign-in.ts";

const account = "0".repeat(32), login = { token: "fixture-only", accountId: account };
const [a, b, c, you] = ["a@example.invalid", "b@example.invalid", "c@example.invalid", "you@example.invalid"];
const membersLogin = { id: "members", type: "cloudflare", config: { restrict_to_account_members: true } }, pin = { id: "pin", type: "onetimepin", config: {} };
const rule = (email: string) => ({ email: { email } });

/** `worker`: the host is deployed. */
const cloudflare = (t: { after: (clean: () => void) => void }, worker = true) => {
  const before = { ...process.env }, realFetch = globalThis.fetch;
  t.after(() => { process.env = before; globalThis.fetch = realFetch; });
  Object.assign(process.env, { CLOUDFLARE_API_TOKEN: login.token, CLOUDFLARE_ACCOUNT_ID: account, CI: "true" });
  const fake = { app: undefined as any, worker, writes: 0, ignoresWrites: false, workflows: [] as object[], organization: true, mayAddLogins: true, added: [] as object[],
    logins: [{ id: "pin", type: "onetimepin", config: {} }] as object[] | undefined, members: [] as object[] };
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init), path = new URL(request.url).pathname.replace(`/client/v4/accounts/${account}`, "");
    const ok = (result: unknown) => Response.json({ success: true, errors: [], messages: [], result, result_info: { page: 1, per_page: 1000, count: 1, total_count: 1, total_pages: 1 } });
    if (request.method === "DELETE") { if (!fake.ignoresWrites) fake.app = undefined; return ok({}); }
    if (request.method === "POST" && path === "/access/identity_providers") {
      if (!fake.mayAddLogins) return Response.json({ success: false, errors: [], messages: [] }, { status: 403 });
      const body = await request.json() as any;
      fake.added.push(body); fake.logins!.push({ id: `added-${body.type}`, ...body });
      return ok(fake.logins!.at(-1));
    }
    if (request.method !== "GET") {
      const body = await request.json() as any;
      fake.writes++;
      if (!fake.ignoresWrites) fake.app = { ...fake.app, ...body, id: "11111111-1111-1111-1111-111111111111", aud: "audience", policies: body.policies.map((policy: any, index: number) => ({ id: `policy-${index}`, reusable: false, precedence: index + 1, ...policy })) };
      return ok(fake.app);
    }
    if (path === "/access/organizations" && fake.organization) return ok({ auth_domain: "fixture.cloudflareaccess.com" });
    if (path === "/access/apps") return ok(fake.app ? [fake.app] : []);
    if (path === "/access/identity_providers" && fake.logins) return ok(fake.logins);
    if (path === "/members") { const at = (Number(new URL(request.url).searchParams.get("page")) - 1) * 50; return ok(fake.members.slice(at, at + 50)); }
    if (path === "/access/service_tokens") return ok([{ id: "agents-token", name: "effect-ci-agents" }]);
    if (path.startsWith("/access/apps/") && fake.app) return ok(fake.app);
    if (path === "/workflows/effect-ci/versions") return ok(fake.workflows);
    if (path === "/workers/scripts/effect-ci/settings" && fake.worker) return ok({ bindings: Object.entries({ EFFECT_CI_HOST_NAME: "effect-ci", EFFECT_CI_ACCESS_AUD: "audience" }).map(([name, text]) => ({ name, type: "plain_text", text })) });
    return Response.json({ success: false, errors: [{ code: 11021, message: "not found" }] }, { status: 404 });
  }) as typeof fetch;

  const state = {}, said: string[] = [], asked: string[] = [];
  /** `ci setup`, with `--email` when named, and `--members` or `--no-members`. `during`: what someone does on Cloudflare
   * between its plan and its writes. `answer`: a person is there to ask. */
  const setup = async (named?: ReadonlyArray<string>, options: { readonly during?: () => void; readonly plan?: boolean; readonly members?: boolean; readonly answer?: boolean } = {}) => {
    for (const key of ["OPERATORS_CHOSEN", "OPERATOR_EMAILS", "MEMBERS"]) delete process.env[`EFFECT_CI_${key}`];
    if (named) process.env.EFFECT_CI_OPERATOR_EMAILS = named.join(",");
    if (options.members !== undefined) process.env.EFFECT_CI_MEMBERS = options.members ? "1" : "0";
    process.env.EFFECT_CI_OPERATORS_CHOSEN = [...(named ? ["emails"] : []), ...(options.members === undefined ? [] : ["members"])].join(",");
    const ask = options.answer === undefined ? undefined : async (question: string) => { asked.push(question); return options.answer!; };
    asked.length = 0;
    said.length = 0; fake.writes = 0;
    const log = console.error;
    console.error = (line: string) => { said.push(line); };
    try {
      const { access, broken } = await liveHost(login, "effect-ci", { EFFECT_CI_MAX_RUNS: "20" });
      if (broken) throw broken;
      keepOperators(process.env, "effect-ci", access, you);
      const later = await prepareLogins(login, "effect-ci", process.env, access, { ask, plan: options.plan ?? false });
      const stack = Alchemy.Stack("HostAccess", { providers: Layer.mergeAll(Providers.providers, HostAccessProvider.pipe(Layer.provide(Providers.providers))) as any, state: inMemoryState(state) as any }, Effect.gen(function* () {
        yield* hostAccess({ name: "effect-ci", people: wantedPeople(process.env), accountId: account, agents: "agents-token" });
      }) as any);
      const actions = await Effect.runPromise(Effect.gen(function* () {
        const plan = yield* Alchemist.plan({ stack: stack as any, stage: "test", operation: "deploy" });
        options.during?.();
        if (!options.plan) yield* Effect.asVoid(Alchemist.apply(plan));
        return plan.resources.map(resource => resource.action);
      }).pipe(Effect.provide(Alchemist.layer()), Effect.provideService(SuppressMissingProviderConfig, true), Effect.scoped) as Effect.Effect<string[], unknown>);
      if (!options.plan) fake.worker = true;
      await confirmOperators(login, "effect-ci", process.env, access, { ...(options.plan ? { plan: true } : {}), wait: 1, ask: later && !options.plan ? ask : undefined });
      return { actions, writes: fake.writes, said: [...said], asked: [...asked] };
    } finally { console.error = log; }
  };
  /** The Access part of `ci teardown`. */
  const teardown = () => Effect.runPromise(Effect.gen(function* () {
    const stack = Alchemy.Stack("HostAccess", { providers: Layer.mergeAll(Providers.providers, HostAccessProvider.pipe(Layer.provide(Providers.providers))) as any, state: inMemoryState(state) as any }, Effect.void as any);
    const plan = yield* Alchemist.plan({ stack: stack as any, stage: "test", operation: "destroy" });
    yield* Alchemist.apply(plan);
    return plan.resources.map(resource => resource.action);
  }).pipe(Effect.provide(Alchemist.layer()), Effect.provideService(SuppressMissingProviderConfig, true), Effect.scoped) as Effect.Effect<string[], unknown>);
  const people = () => fake.app.policies[0].include.map((each: any) => each.email?.email ?? (each.cloudflare_account_member?.account_id === account ? "members" : JSON.stringify(each)));
  const dashboard = (change: (policy: any, app: any) => void) => { fake.app = structuredClone(fake.app); change(fake.app.policies[0], fake.app); };
  return { fake, setup, teardown, people, dashboard };
};

test("an Access application Cloudflare keeps is not reported as removed, and the next teardown deletes it", async t => {
  const { fake, setup, teardown } = cloudflare(t);
  await setup([a]);
  fake.ignoresWrites = true;
  await assert.rejects(teardown(), /Access application effect-ci \(1+-.*\) is still there after Cloudflare said it was deleted/);
  fake.ignoresWrites = false;
  assert.deepEqual([await teardown(), fake.app], [["delete"], undefined]);
});

test("--email writes the list it names, whatever the dashboard changed since the last deploy", async t => {
  const { setup, people, dashboard } = cloudflare(t);
  await setup([a]);
  assert.deepEqual(people(), [a]);
  // Asked for what the last deploy wrote: Alchemy alone sees nothing to do.
  dashboard(policy => { policy.include = [rule(a), rule(b)]; });
  const planned = await setup([a], { plan: true });
  assert.deepEqual([planned.actions, planned.writes, planned.said, people()], [["update"], 0, [`Who may sign in to effect-ci would become: ${a}; removed ${b} (a session they already have ends within 24 hours)`], [a, b]]);
  const removed = await setup([a]);
  assert.deepEqual([people(), removed.said], [[a], [`Who may sign in to effect-ci is now: ${a}; removed ${b} (a session they already have ends within 24 hours)`]]);

  await setup([a, b]);
  dashboard(policy => { policy.include = [rule(a)]; });
  assert.deepEqual([(await setup([a, b])).said, people()], [[`Who may sign in to effect-ci is now: ${a}, ${b}; added ${b}`], [a, b]]);
  assert.deepEqual(await setup([a, b]), { actions: ["noop"], writes: 0, said: [], asked: [] }, "nothing to change, nothing said");
});

test("rules setup can't write stop it, and --email clears them as its message says", async t => {
  const { setup, people, dashboard, fake } = cloudflare(t);
  for (const [change, reason] of [
    [(policy: any) => policy.include.push({ email_domain: { domain: "example.invalid" } }), 'its Access policy "operators" has rules other than emails and this account\'s members'],
    [(policy: any) => { policy.require = [{ auth_method: { auth_method: "mfa" } }]; }, 'its Access policy "operators" has rules other than emails and this account\'s members'],
    [(policy: any) => { policy.exclude = [rule(b)]; }, 'its Access policy "operators" has rules other than emails and this account\'s members'],
    [(policy: any) => { policy.approval_required = true; policy.approval_groups = [{ approvals_needed: 1 }]; }, 'its Access policy "operators" requires approval'],
    [(policy: any) => { policy.isolation_required = true; }, 'its Access policy "operators" requires an isolated browser'],
    [(policy: any) => { policy.purpose_justification_required = true; }, 'its Access policy "operators" asks for a reason'],
    [(_: any, app: any) => { app.policies[1].include = [{ any_valid_service_token: {} }]; }, 'its Access policy "agents" has rules other than emails and this account\'s members'],
    [(_: any, app: any) => app.policies.push({ id: "extra", name: "everyone", decision: "bypass", include: [{ everyone: {} }] }), 'its Access policy "everyone" has rules other than emails and this account\'s members'],
  ] as const) {
    await setup([a, b]);
    dashboard(change);
    const as = structuredClone(fake.app);
    await assert.rejects(setup(), new RegExp(`Can't keep who may sign in to effect-ci as it is: ${reason}\\. Nothing was changed\\.`));
    assert.deepEqual([fake.writes, fake.app], [0, as], reason);
    assert.deepEqual((await setup([a, b])).said, [`Who may sign in to effect-ci is now: ${a}, ${b} (before, ${reason})`]);
    assert.deepEqual([people(), fake.app.policies.length], [[a, b], 2], reason);
    assert.deepEqual((await setup()).writes, 0);
  }
});

test("no deploy drops a policy's session length or a required security key", async t => {
  const { setup, people, dashboard, fake } = cloudflare(t);
  await setup([a, b]);
  const mfa = { allowed_authenticators: ["security_key"], mfa_disabled: false, session_duration: "1h" };
  // Renamed, so that a deploy has to write the whole application.
  dashboard((policy, app) => { policy.session_duration = "30m"; app.policies[1].session_duration = "2h"; app.name = "My CI"; app.mfa_config = mfa; });
  const kept = () => [fake.app.name, fake.app.mfa_config, fake.app.policies.map((policy: any) => policy.session_duration)];
  assert.ok((await setup()).writes > 0);
  assert.deepEqual([kept(), people()], [["effect-ci", mfa, ["30m", "2h"]], [a, b]]);
  assert.equal((await setup()).writes, 0);
  await setup([a, c]);
  assert.deepEqual([kept(), people()], [["effect-ci", mfa, ["30m", "2h"]], [a, c]]);

  // On the policy itself, Alchemy would drop it: no setup goes on, --email included, nor does one already running.
  const onPolicy = () => dashboard(policy => { policy.mfa_config = mfa; });
  for (const named of [undefined, [a]]) {
    dashboard((_, app) => { app.name = "My CI"; });
    await assert.rejects(setup(named, { during: onPolicy }), /changed during this deploy.*its own MFA settings/);
    await assert.rejects(setup(named), /"operators" has its own MFA settings, which a deploy would remove\. Nothing was changed\.\nSet them on the Access application instead/);
    assert.equal(fake.writes, 0);
    assert.deepEqual([fake.app.policies[0].mfa_config, people()], [mfa, [a, c]]);
    dashboard(policy => { delete policy.mfa_config; });
  }
});

test("setup never says it changed the list when Cloudflare still has another", async t => {
  const { setup, dashboard, fake } = cloudflare(t);
  await setup([a]);
  dashboard(policy => { policy.include = [rule(a), rule(b)]; });
  fake.ignoresWrites = true;
  await assert.rejects(setup([a, c]), new RegExp(`deployed, but who may sign in to effect-ci is not what you asked for: ${b} still can, ${c} still can't\\.`));
});

test("someone removed while a deploy runs stays out", async t => {
  const { setup, people, dashboard } = cloudflare(t);
  await setup([a, b, c]);
  // It read a and b, and has to write the application, for its name.
  dashboard((policy, app) => { policy.include = [rule(a), rule(b)]; app.name = "My CI"; });
  await setup(undefined, { during: () => dashboard(policy => { policy.include = [rule(a)]; }) });
  assert.deepEqual(people(), [a]);
  // A rule it can't write back stops the write.
  dashboard((_, app) => { app.name = "My CI"; });
  await assert.rejects(setup(undefined, { during: () => dashboard(policy => { policy.approval_required = true; }) }), /changed during this deploy/);
});

test("a renamed application gets its name back, and is named when its Worker is gone", async t => {
  const { setup, people, dashboard, fake } = cloudflare(t);
  await setup([a, b]);
  dashboard((_, app) => { app.name = "My CI"; });
  await setup();
  assert.deepEqual([fake.app.name, people()], ["effect-ci", [a, b]]);

  dashboard((_, app) => { app.name = "My CI"; });
  fake.worker = false; fake.workflows = [{}];
  await assert.rejects(setup(), /Access application My CI/);
});

test("setup says who still has no way to sign in, on an account whose only login is for its members", async t => {
  const { setup, people, dashboard, fake } = cloudflare(t);
  // More members than one page has.
  fake.members = [...Array.from({ length: 50 }, (_, index) => ({ status: "accepted", email: `m${index}@example.invalid` })), { status: "accepted", user: { email: a.toUpperCase() } }, { status: "pending", email: b }];
  fake.logins = [membersLogin];
  const cant = (who: string) => new RegExp(`^On the list, but not able to sign in yet: ${who}\\. effect-ci offers no login for people outside this Cloudflare account\\.\\nInvite them`);
  // A new host too, and a plan before it.
  assert.match((await setup([a, b], { plan: true })).said.at(-1)!, cant(b));
  assert.match((await setup([a, b])).said.at(-1)!, cant(b));
  const { said } = await setup([a, b, c]);
  assert.deepEqual([said.length, people()], [1, [a, b, c]]);
  assert.match(said[0]!, cant(`${b}, ${c}`));
  assert.equal((await setup([a])).said.length, 1);
  assert.deepEqual((await setup()).said, []);

  // Any other login may let them in.
  for (const logins of [[membersLogin, pin], [{ ...membersLogin, config: { restrict_to_account_members: false } }], [{ id: "google", type: "google", config: {} }]]) {
    fake.logins = logins;
    assert.doesNotMatch((await setup([a, c])).said.join(), /Not able/);
  }
  // Not one this application doesn't offer.
  fake.logins = [membersLogin, pin];
  dashboard((_, app) => { app.allowed_idps = ["members"]; });
  assert.match((await setup([a, c])).said.at(-1)!, cant(c));
  // Not knowing is said too, and fails nothing.
  fake.logins = undefined;
  assert.deepEqual((await setup([a, c])).said, ["Couldn't check that everyone has a way to sign in to effect-ci: Cloudflare API /access/identity_providers failed with HTTP 404"]);
});

test("--email with no address is refused", async t => {
  const { setup, fake } = cloudflare(t);
  await setup([a]);
  for (const empty of ["", " ", " , "]) await assert.rejects(setup([empty]), /--email needs an address/);
  assert.equal(fake.writes, 0);
});

const everyone = "every member of this Cloudflare account", anyRole = "A member may push whatever their role in the account. To let in only people you name: ci setup --name effect-ci --no-members";
const outsiders = "Someone outside the account can sign in with a code by email, once you name them: ci setup --name effect-ci --email <address>";

test("a new host lets in the account's members and you; an existing one only with --members", async t => {
  const { setup, people, fake } = cloudflare(t, false);
  fake.logins = [membersLogin]; fake.members = [{ status: "accepted", email: you }];
  assert.deepEqual((await setup(undefined, { plan: true })).said, [`Who may sign in to effect-ci would become: ${everyone}, ${you}`, anyRole, outsiders]);
  assert.deepEqual([(await setup()).said, people()], [[`Who may sign in to effect-ci is now: ${everyone}, ${you}`, anyRole, outsiders], ["members", you]]);
  assert.deepEqual(await setup(), { actions: ["noop"], writes: 0, said: [], asked: [] });
  assert.deepEqual([(await setup(undefined, { members: false })).said, people()],
    [[`Who may sign in to effect-ci is now: ${you}; removed ${everyone} (a session they already have ends within 24 hours)`], [you]]);
  // It keeps its list, until told.
  assert.deepEqual([(await setup()).writes, people()], [0, [you]]);
  assert.deepEqual([(await setup(undefined, { members: true })).said, people()], [[`Who may sign in to effect-ci is now: ${everyone}, ${you}; added ${everyone}`, anyRole], ["members", you]]);
  // Someone outside, beside them: you stay.
  fake.logins.push(pin);
  assert.deepEqual([(await setup([a])).said, people()], [[`Who may sign in to effect-ci is now: ${everyone}, ${a}, ${you}; added ${a}`], ["members", a, you]]);
  // Only people named.
  assert.deepEqual([(await setup([b], { members: false })).writes > 0, people()], [true, [b]]);
});

test("--no-members makes a new host for the people it names, or for you", async t => {
  for (const [named, expected] of [[undefined, [you]], [[a, b], [a, b]]] as const) {
    const { setup, people } = cloudflare(t, false);
    assert.deepEqual([(await setup(named, { members: false })).said, people()], [[`Who may sign in to effect-ci is now: ${expected.join(", ")}`], expected]);
  }
});

test("a list a deploy brings itself, not from setup's flags, is all of a new host's", () => {
  const env: Record<string, string | undefined> = { EFFECT_CI_OPERATOR_EMAILS: a };
  keepOperators(env, "effect-ci", undefined, you);
  assert.deepEqual(wantedPeople(env), { emails: [a], members: false });
});

test("members come and go only by the flags, whoever changes them during a deploy", async t => {
  const { setup, people, dashboard, fake } = cloudflare(t, false);
  fake.logins = [membersLogin, pin];
  await setup();
  // Taken off while a deploy that has to write runs, and while --email does.
  const off = () => dashboard(policy => { policy.include = policy.include.filter((each: any) => each.email); });
  dashboard((_, app) => { app.name = "My CI"; });
  await setup(undefined, { during: off });
  assert.deepEqual(people(), [you]);
  await setup(undefined, { members: true });
  await assert.rejects(setup([a], { during: off }), /not what you asked for: this account's members still can't/);
  assert.deepEqual(people(), [a, you]);
  // Another account's members aren't ours to keep.
  dashboard(policy => policy.include.push({ cloudflare_account_member: { account_id: "f".repeat(32) } }));
  await assert.rejects(setup(), /rules other than emails and this account's members/);
  await setup([a]);
  assert.deepEqual(people(), [a]);
  // Members who needed an approval don't get in without it because someone was named.
  await setup(undefined, { members: true });
  dashboard(policy => { policy.approval_required = true; });
  await assert.rejects(setup(), /requires approval[^]*ci setup --name effect-ci --members --email <address>/);
  await setup([a]);
  assert.deepEqual(people(), [a]);
});

test("no login for members: setup asks to add it, and without a yes the host is yours only", async t => {
  for (const answer of [undefined, false, true]) {
    const { setup, people, fake } = cloudflare(t, false);
    const { said, asked } = await setup(undefined, answer === undefined ? {} : { answer });
    assert.equal(asked.length, answer === undefined ? 0 : 1);
    if (asked.length) assert.match(asked[0]!, /^This account's members can't sign in yet: that needs the Cloudflare login\.\nAdd it to this Cloudflare account\? Its other Access applications/);
    assert.deepEqual(fake.added, answer ? [{ name: "Cloudflare", type: "cloudflare", config: { restrict_to_account_members: true } }] : []);
    assert.deepEqual(people(), answer ? ["members", you] : [you]);
    if (answer) assert.deepEqual(said, ["Added the Cloudflare login, to this account.", `Who may sign in to effect-ci is now: ${everyone}, ${you}`, anyRole, outsiders]);
    else {
      assert.match(said[0]!, /members can't sign in yet\. Add the Cloudflare login[^]*cf zero-trust identity-providers create[^]*So effect-ci lets in only you@example\.invalid\. To let the members in later: ci setup --name effect-ci --members$/);
      assert.equal(said[1], `Who may sign in to effect-ci is now: ${you}`);
      // Asked for outright, it stops instead.
      await assert.rejects(setup(undefined, { members: true, ...(answer === undefined ? {} : { answer }) }), /members can't sign in yet[^]*Nothing else was changed\.$/);
      assert.deepEqual([fake.writes, people()], [0, [you]]);
    }
  }
  // Nor is it added by a plan, or by a login that may not.
  const { setup, people, fake } = cloudflare(t, false);
  const planned = await setup(undefined, { plan: true, answer: true });
  assert.deepEqual([planned.asked, fake.added], [[], []]);
  assert.match(planned.said[0]!, /So effect-ci would let in only/);
  fake.mayAddLogins = false;
  assert.match((await setup(undefined, { answer: true })).said[0]!, /^The Cloudflare login wasn't added: .*HTTP 403/);
  assert.deepEqual(people(), [you]);
});

test("an application that doesn't offer the members' login says so, and nothing is added", async t => {
  const { setup, dashboard, fake } = cloudflare(t, false);
  fake.logins = [membersLogin, pin];
  await setup(undefined, { members: false });
  dashboard((_, app) => { app.allowed_idps = ["pin"]; });
  await assert.rejects(setup(undefined, { members: true, answer: true }), /effect-ci's Access application doesn't offer the Cloudflare login\. Turn it on there/);
  assert.deepEqual([fake.added, fake.writes], [[], 0]);
});

test("--email for someone outside the account offers the emailed code, and never says they were added without it", async t => {
  const { setup, people, fake } = cloudflare(t, false);
  fake.logins = [membersLogin]; fake.members = [{ status: "accepted", email: you }];
  await setup();
  const no = await setup([a], { answer: false });
  assert.deepEqual(no.asked, [`${a} can't sign in yet: that needs the One-time PIN login, which emails a code.\nAdd it to this Cloudflare account? Its other Access applications that don't choose their logins will offer it too.`]);
  assert.doesNotMatch(no.said.join("\n"), /added|is now/);
  assert.match(no.said.join("\n"), new RegExp(`^On the list, but not able to sign in yet: ${a}\\.`));
  const yes = await setup([a], { answer: true });
  assert.deepEqual([fake.added, people()], [[{ name: "One-time PIN login", type: "onetimepin", config: {} }], ["members", a, you]]);
  assert.deepEqual(yes.said, ["Added the One-time PIN login, which emails a code, to this account."]);
  assert.deepEqual((await setup([a, b], { answer: true })).asked, []);
});

test("an account without Zero Trust gets it from the deploy: setup asks about logins after that", async t => {
  const { setup, people, fake } = cloudflare(t, false);
  fake.organization = false; fake.logins = undefined; fake.members = [{ status: "accepted", email: you }];
  const { said, asked } = await setup([a], { answer: true, during: () => { fake.organization = true; fake.logins = [membersLogin]; } });
  assert.deepEqual([asked.length, people()], [1, ["members", a, you]]);
  assert.deepEqual(said, ["Added the One-time PIN login, which emails a code, to this account.", `Who may sign in to effect-ci is now: ${everyone}, ${a}, ${you}`, anyRole, outsiders]);
});

test("a host with a list of emails is offered the Cloudflare login for those in the account, and its list stays", async t => {
  const host = async (logins: object[] = [pin], members = [{ status: "accepted", email: a.toUpperCase() }]) => {
    const made = cloudflare(t);
    made.fake.logins = logins; made.fake.members = members;
    await made.setup([a, b]);
    return made;
  };
  const { setup, teardown, people, fake } = await host();
  // Nobody to ask, a plan, or a no: nothing is added.
  for (const options of [{}, { plan: true, answer: true }]) assert.deepEqual([(await setup(undefined, options)).asked, fake.added], [[], []]);
  const no = await setup(undefined, { answer: false });
  assert.deepEqual([no.asked, no.said, fake.added], [[`${a} can't sign in with Cloudflare yet: that needs the Cloudflare login.\nAdd it to this Cloudflare account? Its other Access applications that don't choose their logins will offer it too.`], [], []]);
  const yes = await setup(undefined, { answer: true });
  assert.deepEqual([yes.said, yes.writes, fake.added, people()], [["Added the Cloudflare login, to this account."], 0, [{ name: "Cloudflare", type: "cloudflare", config: { restrict_to_account_members: true } }], [a, b]]);
  assert.deepEqual((await setup(undefined, { answer: true })).asked, []);
  // It's the account's, not the host's.
  await teardown();
  assert.deepEqual([fake.app, fake.logins!.length], [undefined, 2]);

  // None of them is in the account, the application wouldn't offer it, or Cloudflare doesn't say.
  assert.deepEqual((await (await host([pin], [])).setup(undefined, { answer: true })).asked, []);
  const chosen = await host();
  chosen.dashboard((_, app) => { app.allowed_idps = ["pin"]; });
  assert.deepEqual((await chosen.setup(undefined, { answer: true })).asked, []);
  const unread = await host();
  unread.fake.logins = undefined;
  assert.deepEqual([(await unread.setup(undefined, { answer: true })).asked, unread.people()], [[], [a, b]]);
});
