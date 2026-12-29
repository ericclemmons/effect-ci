// `ci push` in a project without a host, on a computer that has one for another project. Whose host setup and teardown mean is in ../domain/ownership.
import assert from "node:assert/strict";
import test from "node:test";
import { account } from "../models/ownership/account.ts";

test("a push before setup goes nowhere: blog's host is still there after shop has set up and torn down its own", async () => {
  const { run } = account(), env = { CF_ACCESS_CLIENT_ID: "me.access", CF_ACCESS_CLIENT_SECRET: "fixture-only" }, url = (host: string) => `https://${host}.t.workers.dev`;
  const project = (name: string) => async (command: string) => {
    const { error, said, has } = await run({ op: "ci", in: name, origin: `https://github.com/me/${name}.git`, args: command.split(" ").slice(1), env });
    const remotes = (await run({ op: "remotes", in: name })).said;
    return { error, has, remotes, text: [...said, error].join("\n") };
  };
  const blog = project("blog"), shop = project("shop"), { has: blogs, remotes } = await blog("ci setup");
  assert.deepEqual(remotes, [`cloudflare ${url("effect-ci-blog")}/git/blog.git`, "origin https://github.com/me/blog.git"]);
  assert.match((await blog(`ci login ${url("effect-ci-blog")}`)).text, /Signed in/);
  const pushed = await shop("ci push");
  assert.match(pushed.text, /This project has no Effect CI host\. Run ci setup, or ci login <host> for one that exists\./);
  assert.deepEqual(pushed.remotes, ["origin https://github.com/me/shop.git"]);
  const set = await shop("ci setup");
  assert.equal(set.error, undefined);
  assert.ok(set.has.includes("worker effect-ci-shop") && set.has.includes("worker effect-ci-blog"));
  const gone = await shop("ci teardown --yes");
  assert.match(gone.text, /Removed Git remote cloudflare[^]*Removed host effect-ci-shop/);
  assert.deepEqual([gone.has, gone.remotes], [blogs, ["origin https://github.com/me/shop.git"]]);
});
