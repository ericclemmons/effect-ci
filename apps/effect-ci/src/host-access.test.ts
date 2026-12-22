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
import { existingHost, hostAccess, HostAccessProvider } from "../host-access.ts";
import { confirmOperators, keepOperators, liveHost } from "../live-settings.ts";

const account = "0".repeat(32), login = { token: "fixture-only", accountId: account };
const [a, b, c] = ["a@example.invalid", "b@example.invalid", "c@example.invalid"];
const rule = (email: string) => ({ email: { email } });

const cloudflare = (t: { after: (clean: () => void) => void }) => {
  const before = { ...process.env }, realFetch = globalThis.fetch;
  t.after(() => { process.env = before; globalThis.fetch = realFetch; });
  Object.assign(process.env, { CLOUDFLARE_API_TOKEN: login.token, CLOUDFLARE_ACCOUNT_ID: account, CI: "true" });
  const fake = { app: undefined as any, worker: true, writes: 0, ignoresWrites: false, workflows: [] as object[],
    logins: [{ id: "pin", type: "onetimepin", config: {} }] as object[] | undefined, members: [] as object[] };
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init), path = new URL(request.url).pathname.replace(`/client/v4/accounts/${account}`, "");
    const ok = (result: unknown) => Response.json({ success: true, errors: [], messages: [], result, result_info: { page: 1, per_page: 1000, count: 1, total_count: 1, total_pages: 1 } });
    if (request.method === "DELETE") { if (!fake.ignoresWrites) fake.app = undefined; return ok({}); }
    if (request.method !== "GET") {
      const body = await request.json() as any;
      fake.writes++;
      if (!fake.ignoresWrites) fake.app = { ...fake.app, ...body, id: "11111111-1111-1111-1111-111111111111", aud: "audience", policies: body.policies.map((policy: any, index: number) => ({ id: `policy-${index}`, reusable: false, precedence: index + 1, ...policy })) };
      return ok(fake.app);
    }
    if (path === "/access/apps") return ok(fake.app ? [fake.app] : []);
    if (path === "/access/identity_providers" && fake.logins) return ok(fake.logins);
    if (path === "/members") { const at = (Number(new URL(request.url).searchParams.get("page")) - 1) * 50; return ok(fake.members.slice(at, at + 50)); }
    if (path === "/access/service_tokens") return ok([{ id: "agents-token", name: "effect-ci-agents" }]);
    if (path.startsWith("/access/apps/") && fake.app) return ok(fake.app);
    if (path === "/workflows/effect-ci/versions") return ok(fake.workflows);
    if (path === "/workers/scripts/effect-ci/settings" && fake.worker) return ok({ bindings: Object.entries({ EFFECT_CI_HOST_NAME: "effect-ci", EFFECT_CI_ACCESS_AUD: "audience" }).map(([name, text]) => ({ name, type: "plain_text", text })) });
    return Response.json({ success: false, errors: [{ code: 11021, message: "not found" }] }, { status: 404 });
  }) as typeof fetch;

  const state = {}, said: string[] = [];
  /** `ci setup`, with `--email` when named. `during`: what someone does on Cloudflare between its plan and its writes. */
  const setup = async (named?: ReadonlyArray<string>, options: { readonly during?: () => void; readonly adopt?: boolean; readonly plan?: boolean } = {}) => {
    delete process.env.EFFECT_CI_OPERATORS_CHOSEN; delete process.env.EFFECT_CI_OPERATOR_EMAILS;
    if (named) Object.assign(process.env, { EFFECT_CI_OPERATORS_CHOSEN: "1", EFFECT_CI_OPERATOR_EMAILS: named.join(",") });
    said.length = 0; fake.writes = 0;
    const log = console.error;
    console.error = (line: string) => { said.push(line); };
    try {
      const { access, applicationId } = await liveHost(login, "effect-ci", { EFFECT_CI_MAX_RUNS: "20" }, options.adopt);
      keepOperators(process.env, "effect-ci", access);
      const stack = Alchemy.Stack("HostAccess", { providers: Layer.mergeAll(Providers.providers, HostAccessProvider.pipe(Layer.provide(Providers.providers))) as any, state: inMemoryState(state) as any }, Effect.gen(function* () {
        const existing = yield* existingHost("effect-ci");
        yield* hostAccess({ name: "effect-ci", emails: process.env.EFFECT_CI_OPERATOR_EMAILS!.split(","), agents: "agents-token", applicationId: applicationId ?? existing.accessId });
      }) as any);
      const actions = await Effect.runPromise(Effect.gen(function* () {
        const plan = yield* Alchemist.plan({ stack: stack as any, stage: "test", operation: "deploy", adopt: options.adopt ?? false });
        options.during?.();
        if (!options.plan) yield* Effect.asVoid(Alchemist.apply(plan));
        return plan.resources.map(resource => resource.action);
      }).pipe(Effect.provide(Alchemist.layer()), Effect.provideService(SuppressMissingProviderConfig, true), Effect.scoped) as Effect.Effect<string[], unknown>);
      await confirmOperators(login, "effect-ci", process.env, access, { ...(options.plan ? { plan: true } : {}), wait: 1 });
      return { actions, writes: fake.writes, said: [...said] };
    } finally { console.error = log; }
  };
  /** The Access part of `ci teardown`. */
  const teardown = () => Effect.runPromise(Effect.gen(function* () {
    const stack = Alchemy.Stack("HostAccess", { providers: Layer.mergeAll(Providers.providers, HostAccessProvider.pipe(Layer.provide(Providers.providers))) as any, state: inMemoryState(state) as any }, Effect.void as any);
    const plan = yield* Alchemist.plan({ stack: stack as any, stage: "test", operation: "destroy" });
    yield* Alchemist.apply(plan);
    return plan.resources.map(resource => resource.action);
  }).pipe(Effect.provide(Alchemist.layer()), Effect.provideService(SuppressMissingProviderConfig, true), Effect.scoped) as Effect.Effect<string[], unknown>);
  const people = () => fake.app.policies[0].include.map((each: any) => each.email?.email ?? JSON.stringify(each));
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
  assert.deepEqual(await setup([a, b]), { actions: ["noop"], writes: 0, said: [] }, "nothing to change, nothing said");
});

test("rules setup can't write stop it, and --email clears them as its message says", async t => {
  const { setup, people, dashboard, fake } = cloudflare(t);
  for (const [change, reason] of [
    [(policy: any) => policy.include.push({ email_domain: { domain: "example.invalid" } }), 'its Access policy "operators" has rules other than emails'],
    [(policy: any) => { policy.require = [{ auth_method: { auth_method: "mfa" } }]; }, 'its Access policy "operators" has rules other than emails'],
    [(policy: any) => { policy.exclude = [rule(b)]; }, 'its Access policy "operators" has rules other than emails'],
    [(policy: any) => { policy.approval_required = true; policy.approval_groups = [{ approvals_needed: 1 }]; }, 'its Access policy "operators" requires approval'],
    [(policy: any) => { policy.isolation_required = true; }, 'its Access policy "operators" requires an isolated browser'],
    [(policy: any) => { policy.purpose_justification_required = true; }, 'its Access policy "operators" asks for a reason'],
    [(_: any, app: any) => { app.policies[1].include = [{ any_valid_service_token: {} }]; }, 'its Access policy "agents" has rules other than emails'],
    [(_: any, app: any) => app.policies.push({ id: "extra", name: "everyone", decision: "bypass", include: [{ everyone: {} }] }), 'its Access policy "everyone" has rules other than emails'],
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

test("a renamed application gets its name back, and is found by its service token when its Worker is gone", async t => {
  const { setup, people, dashboard, fake } = cloudflare(t);
  await setup([a, b]);
  dashboard((_, app) => { app.name = "My CI"; });
  await setup();
  assert.deepEqual([fake.app.name, people()], ["effect-ci", [a, b]]);

  dashboard((_, app) => { app.name = "My CI"; });
  fake.worker = false; fake.workflows = [{}];
  await assert.rejects(setup(), /Access application My CI/);
  await setup(undefined, { adopt: true });
  assert.deepEqual([fake.app.name, people()], ["effect-ci", [a, b]]);
  // Gone too: who could sign in isn't known, so setup asks.
  fake.app = undefined;
  await assert.rejects(setup(undefined, { adopt: true }), /its Access application wasn't found\. Nothing was changed\.[^]*--email <address>/);
});

test("setup says who still has no way to sign in, on an account whose only login is for its members", async t => {
  const { setup, dashboard, fake } = cloudflare(t);
  const members = { id: "members", type: "cloudflare", config: { restrict_to_account_members: true } }, pin = { id: "pin", type: "onetimepin", config: {} };
  // More members than one page has.
  fake.members = [...Array.from({ length: 50 }, (_, index) => ({ status: "accepted", email: `m${index}@example.invalid` })), { status: "accepted", user: { email: a.toUpperCase() } }, { status: "pending", email: b }];
  fake.logins = [members];
  const cant = (who: string) => new RegExp(`^Not able to sign in yet: ${who}\\. The only way to sign in to effect-ci is as a member of this Cloudflare account, and they aren't one\\.\\nInvite them`);
  // A new host too, and a plan before it.
  assert.match((await setup([a, b], { plan: true })).said.at(-1)!, cant(b));
  assert.match((await setup([a, b])).said.at(-1)!, cant(b));
  const { said } = await setup([a, b, c]);
  assert.match(said[0]!, new RegExp(`is now: .*added ${c}`));
  assert.match(said[1]!, cant(`${b}, ${c}`));
  assert.equal((await setup([a])).said.length, 1);
  assert.deepEqual((await setup()).said, []);

  // Any other login may let them in.
  for (const logins of [[members, pin], [{ ...members, config: { restrict_to_account_members: false } }], [{ id: "google", type: "google", config: {} }]]) {
    fake.logins = logins;
    assert.doesNotMatch((await setup([a, c])).said.join(), /Not able/);
  }
  // Not one this application doesn't offer.
  fake.logins = [members, pin];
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
