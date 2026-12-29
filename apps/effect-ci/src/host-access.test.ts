// Who may sign in, through a real plan and apply of the host's Access application against a fake Cloudflare. The decisions are in ../domain/access.
import assert from "node:assert/strict";
import test from "node:test";
import { cloudflare, membersLogin, pin, you } from "../models/access/cloudflare.ts";
import { keepOperators, wantedPeople } from "../sign-in.ts";

const [a, b, c] = ["a@example.invalid", "b@example.invalid", "c@example.invalid"];
const rule = (email: string) => ({ email: { email } });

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

test("setup says how to go on when it can't keep who may sign in, and what --email then changed", async t => {
  const { setup, dashboard, fake } = cloudflare(t);
  fake.logins = [membersLogin, pin];
  await setup([a], { members: true });
  dashboard(policy => { policy.approval_required = true; });
  await assert.rejects(setup(), /requires approval\. Nothing was changed\.\n[^]*ci setup --name effect-ci --members --email <address>/);
  assert.match((await setup([a, b])).said[0]!, /\(before, its Access policy "operators" requires approval\)$/);
  dashboard(policy => { policy.mfa_config = { mfa_disabled: false }; });
  await assert.rejects(setup([a]), /its own MFA settings, which a deploy would remove\. Nothing was changed\.\nSet them on the Access application instead/);
});

test("setup never says it changed the list when Cloudflare still has another", async t => {
  const { setup, dashboard, fake } = cloudflare(t);
  await setup([a]);
  dashboard(policy => { policy.include = [rule(a), rule(b)]; });
  fake.ignoresWrites = true;
  await assert.rejects(setup([a, c]), new RegExp(`deployed, but who may sign in to effect-ci is not what you asked for: ${b} still can, ${c} still can't\\.`));
  fake.logins = [membersLogin, pin];
  await assert.rejects(setup([a], { members: true }), /not what you asked for: this account's members still can't/);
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

test("setup says when the account's members may sign in, and when they no longer may", async t => {
  const { setup, people, fake } = cloudflare(t, false);
  fake.logins = [membersLogin]; fake.members = [{ status: "accepted", email: you }];
  assert.deepEqual((await setup(undefined, { plan: true })).said, [`Who may sign in to effect-ci would become: ${everyone}, ${you}`, anyRole, outsiders]);
  assert.deepEqual([(await setup()).said, people()], [[`Who may sign in to effect-ci is now: ${everyone}, ${you}`, anyRole, outsiders], ["members", you]]);
  assert.deepEqual(await setup(), { actions: ["noop"], writes: 0, said: [], asked: [] });
  assert.deepEqual([(await setup(undefined, { members: false })).said, people()],
    [[`Who may sign in to effect-ci is now: ${you}; removed ${everyone} (a session they already have ends within 24 hours)`], [you]]);
  assert.deepEqual([(await setup(undefined, { members: true })).said, people()], [[`Who may sign in to effect-ci is now: ${everyone}, ${you}; added ${everyone}`, anyRole], ["members", you]]);
});

test("a list a deploy brings itself, not from setup's flags, is all of a new host's", () => {
  const env: Record<string, string | undefined> = { EFFECT_CI_OPERATOR_EMAILS: a };
  keepOperators(env, "effect-ci", undefined, you);
  assert.deepEqual(wantedPeople(env), { emails: [a], members: false });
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
      assert.match(said[0]!, /members can't sign in yet\. Add the Cloudflare login[^]*cf zero-trust identity-providers create[^]*So effect-ci lets in only ada@example\.invalid\. To let the members in later: ci setup --name effect-ci --members$/);
      assert.equal(said[1], `Who may sign in to effect-ci is now: ${you}`);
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
