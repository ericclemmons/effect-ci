import assert from "node:assert/strict";
import test from "node:test";
import { answering, isNotAnswering } from "./answering.ts";
import { setup } from "./git-host.test-support.ts";

const after = <A>(ms: number, value: A) => new Promise<A>(resolve => setTimeout(resolve, ms, value));
const never = () => new Promise<never>(() => undefined);

test("a read that says nothing is asked once more; what comes too late is handed back, a refusal is passed on at once", async () => {
  let asked = 0;
  const unused: string[] = [];
  const read = (first: number, second: number) => { let n = 0; return () => { asked++; return after(n++ ? second : first, n > 1 ? "second" : "first"); }; };
  assert.equal(await answering("a", read(1, 1), undefined, 200), "first");
  assert.equal(asked, 1, "one that answers in time is asked once");
  assert.equal(await answering("b", read(500, 1), answer => unused.push(answer), 200), "second");
  assert.equal(await answering("c", read(300, 5000), undefined, 200), "first", "slow, and it still counts");
  await assert.rejects(answering("d", never, undefined, 20), isNotAnswering);
  await after(400, undefined);
  assert.deepEqual(unused, ["first"]);
  asked = 0;
  await assert.rejects(answering("e", async () => { asked++; throw Error("no such repository"); }, undefined, 200), /no such repository/);
  assert.equal(asked, 1);
});

test("real git: a push outlasts one Artifacts call that hangs; when all do, Git says so within seconds, and nothing moved", { timeout: 90_000 }, async t => {
  const revoked: string[] = [];
  /** Artifacts' repository, whose token for a push comes only when `late` does. */
  const lateToken = (opened: unknown, late: Promise<unknown>) => ({ ...opened as object, [Symbol.dispose]() {}, createToken: async () => { await late; return { plaintext: "late" }; }, revokeToken: async (token: string) => { revoked.push(token); return true; } });
  const hanging = async (hangs: (call: number) => boolean, token?: Promise<unknown>) => {
    const host = await setup();
    t.after(host.close);
    const first = host.commit("first");
    assert.equal((await host.push("main")).status, 0);
    const artifacts = host.environment.ARTIFACTS as { get: (name: string) => Promise<unknown> }, get = artifacts.get;
    let call = 0;
    artifacts.get = name => hangs(++call) ? never() : token && call === 2 ? get(name).then(opened => lateToken(opened, token)) : get(name);
    const next = host.commit("next"), started = Date.now(), result = await host.push("main");
    artifacts.get = get;
    return { ...result, moved: host.storageHead("refs/heads/main") === next, stayed: host.storageHead("refs/heads/main") === first, took: Date.now() - started };
  };
  let come = () => {};
  const token = new Promise<void>(resolve => { come = resolve; });
  const [once, answer, push, tokenless] = await Promise.all([hanging(call => call === 1), hanging(() => true), hanging(call => call > 1), hanging(() => false, token)]);
  assert.equal(once.status, 0, once.output);
  assert.ok(once.moved && once.took < 9000, once.output);
  t.diagnostic(answer.output);
  t.diagnostic(push.output);
  for (const failed of [answer, push, tokenless]) {
    assert.notEqual(failed.status, 0);
    assert.match(failed.output, /Cloudflare Artifacts isn't answering/);
    assert.ok(failed.stayed && failed.took < 15_000, `${failed.took} ms`);
  }
  assert.deepEqual(revoked, []);
  come();
  await after(50, undefined);
  assert.deepEqual(revoked, ["late"], "a token that comes too late is revoked, and it is the only one");
  for (const { output } of [push, tokenless]) assert.match(output, /! \[remote rejected\] main -> main \(Cloudflare Artifacts isn't answering/);
});
