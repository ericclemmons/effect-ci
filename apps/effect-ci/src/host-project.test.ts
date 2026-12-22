// Whose host `ci setup`, `ci teardown` and `ci push` mean, typed in a project: never another project's because a remote or the last
// login says so. Each command is the CLI's own, on a fake account.
import assert from "node:assert/strict";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { account, type Said } from "./host-account-commands.fixture.ts";

const signedIn = { CF_ACCESS_CLIENT_ID: "me.access", CF_ACCESS_CLIENT_SECRET: "fixture-only" };
const url = (host: string, account = "t") => `https://${host}.${account}.workers.dev`;
/** A project's repository, and what is typed in it. */
const projects = (t: TestContext) => {
  const { run, forget } = account(t);
  const project = (folder: string, origin?: string) => (command: string, options: object = {}): Said & { said: string[]; text: string } => {
    const done = run("ci", { in: folder, origin, args: command.split(" ").slice(1), env: signedIn, ...options });
    return { ...done, text: `${(done.said ?? []).join("\n")}\n${done.error ?? ""}` };
  };
  return { run, forget, project };
};
const unchanged = (done: Said, has: string[]) => assert.deepEqual([done.changes, done.has, done.error !== undefined], [[], has, true]);

test("a push before setup goes nowhere: blog's host is still there after shop has set up and torn down its own", t => {
  const { project } = projects(t), blog = project("blog", "https://github.com/me/blog.git"), shop = project("shop", "https://github.com/me/shop.git");
  const { has: blogs, done } = blog("ci setup");
  assert.deepEqual(done.remotes, ["origin https://github.com/me/blog.git", `cloudflare ${url("effect-ci-blog")}/git/blog.git`].sort());
  assert.match(blog(`ci login ${url("effect-ci-blog")}`).text, /Signed in/);
  const pushed = shop("ci push");
  assert.match(pushed.text, /This project has no Effect CI host\. Run ci setup, or ci login <host> for one that exists\./);
  assert.deepEqual(pushed.done.remotes, ["origin https://github.com/me/shop.git"]);
  const set = shop("ci setup");
  assert.equal(set.error, undefined);
  assert.ok(set.has.includes("worker effect-ci-shop") && set.has.includes("worker effect-ci-blog"));
  assert.doesNotMatch(shop("ci setup --plan").text, /is shared/);
  const gone = shop("ci teardown --yes");
  assert.match(gone.text, /Removed Git remote cloudflare[^]*Removed host effect-ci-shop/);
  assert.deepEqual([gone.has, gone.done.remotes], [blogs, ["origin https://github.com/me/shop.git"]]);
});

test("a shared host: teardown needs its name, names every project first, and then removes it", t => {
  const { project } = projects(t), blog = project("blog", "https://github.com/me/blog.git"), shop = project("shop", "https://github.com/me/shop.git");
  blog("ci setup");
  const guest = shop("ci setup --name effect-ci-blog"), { has } = guest;
  assert.equal(guest.said[0], "Host effect-ci-blog is shared, and was set up by github.com/me/blog: what setup changes, it changes for every project on it.");
  const on = { name: "effect-ci-blog", on: ["blog", "shop"] };
  for (const command of ["ci teardown", "ci teardown --yes"]) {
    const guest = shop(command, on), owner = blog(command);
    unchanged(guest, has); unchanged(owner, has);
    assert.match(guest.error!, /This project is on host effect-ci-blog, which isn't named after it\. Nothing was deleted\.\nOn it, and without a host once it is gone:\n  blog\n  shop\n[^]*ci teardown --name effect-ci-blog$/);
    assert.match(owner.error!, /Host effect-ci-blog has other projects on it\. Nothing was deleted\.[^]*ci teardown --name effect-ci-blog$/);
  }
  assert.equal(blog("ci setup --plan").said[0], "Host effect-ci-blog is shared: what setup changes, it changes for every project on it (blog, shop).");
  const listed = blog("ci teardown --name effect-ci-blog");
  assert.deepEqual([listed.changes, listed.has], [[], has]);
  assert.match(listed.text, /^These projects lose their host:\n  blog\n  shop\nHost effect-ci-blog would remove:/);
  const gone = blog("ci teardown --name effect-ci-blog --yes");
  assert.deepEqual(gone.has, []);
  assert.match(gone.said[0]!, /These projects lose host effect-ci-blog: blog, shop/);
});

test("a clone from a colleague's host never means the host of that name in this account", t => {
  const { project } = projects(t), { has } = project("effect-ci")("ci setup"), clone = project("x", `${url("effect-ci", "colleague")}/git/x.git`);
  for (const command of ["ci setup", "ci setup --plan", "ci setup --budget 25", "ci teardown", "ci teardown --yes"]) {
    const stopped = clone(command);
    unchanged(stopped, has);
    assert.match(stopped.error!, /This project is on https:\/\/effect-ci\.colleague\.workers\.dev, which isn't in Cloudflare account 0+, where you are signed in\. Nothing was/, command);
    assert.doesNotMatch(stopped.error!, /ci teardown --name/);
  }
});

test("a colleague with a clone of the project is told to sign in and push, and then can", t => {
  const { project } = projects(t), origin = "https://github.com/me/shop.git";
  const { has } = project("shop", origin)("ci setup"), theirs = project("theirs", origin), computer = { computer: "2" };
  const stopped = theirs("ci setup", computer);
  unchanged(stopped, has);
  const [signIn, push, another] = [`ci login ${url("effect-ci-shop")}`, "ci push", "ci setup --name <host>"].map(command => stopped.error!.indexOf(`\n  ${command}\n`)) as [number, number, number];
  assert.ok(0 < signIn && signIn < push && push < another, stopped.error ?? "");
  const torn = theirs("ci teardown --yes", computer);
  unchanged(torn, has);
  assert.match(torn.error!, /There is no state for host effect-ci-shop/);
  assert.deepEqual(theirs(`ci login ${url("effect-ci-shop")}`, computer).done.remotes, [`cloudflare ${url("effect-ci-shop")}/git/shop.git`, `origin ${origin}`]);
});

test("two projects of one name: the second stops, also at a host the first one's setup left half made; the first goes on", t => {
  const { project, run } = projects(t), first = project("a/shop"), second = project("b/shop");
  const half = first("ci setup", { stopAfter: "PUT /workflows/effect-ci-shop" }) as Said & { stopped?: boolean };
  assert.equal(half.stopped, true);
  const { has } = run("list", { name: "effect-ci-shop" });
  for (const command of ["ci setup", "ci setup --plan", "ci teardown --yes"]) {
    const stopped = second(command);
    unchanged(stopped, has);
    assert.match(stopped.error ?? "", new RegExp(`Host effect-ci-shop was partly set up by \\S*${join("a", "shop")}/\\.git, by a setup that stopped`), command);
  }
  assert.equal(first("ci setup").error, undefined);
  const stopped = second("ci setup");
  assert.match(stopped.error!, /Host effect-ci-shop is already set up by [^]*ci setup --name effect-ci-shop\nFor a host of its own/);
  assert.deepEqual(first("ci teardown --yes").has, []);
  // Its name is free again, and the second one's now: the first one's remote is gone with its host.
  assert.equal(second("ci setup").error, undefined);
  assert.match(first("ci teardown --yes").error!, /is already set up by [^]*Nothing was deleted/);
});

test("the remote of a host since set up again by another project isn't enough to tear it down", t => {
  const { project } = projects(t), foo = project("foo"), other = project("effect-ci-foo");
  foo("ci setup");
  other("ci setup --name effect-ci-foo");
  // Only the remote of the project it ran in goes: `other` is left with one.
  assert.equal(foo("ci teardown --name effect-ci-foo --yes").has.length, 0);
  const { has, error } = foo("ci setup");
  assert.equal(error, undefined);
  const stopped = other("ci teardown --yes");
  unchanged(stopped, has);
  assert.match(stopped.error!, /Host effect-ci-foo was set up by \S*\/foo\/\.git, not by this project\. Nothing was deleted\.[^]*ci teardown --name effect-ci-foo$/);
});

test("a host whose state doesn't say who set it up needs its name, also from a project it is named after", t => {
  const { run, project } = projects(t), { has } = run("setup", { name: "effect-ci-shop" }), shop = project("shop", "https://github.com/me/shop.git");
  shop(`ci login ${url("effect-ci-shop")}`);
  const stopped = shop("ci teardown --yes");
  unchanged(stopped, has);
  assert.match(stopped.error!, /Nothing says which project set host effect-ci-shop up\. Nothing was deleted\.[^]*ci teardown --name effect-ci-shop$/);
  assert.deepEqual(shop("ci teardown --name effect-ci-shop --yes").has, []);
});
