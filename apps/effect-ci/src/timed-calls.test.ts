import assert from "node:assert/strict";
import test from "node:test";
import { callLines, timedCalls, type Calls } from "./timed-calls.ts";

test("each call has a span named after the method, and answers, fails and closes as the object itself does", async () => {
  const names: string[] = [];
  const calls: Calls = { time: async (_where, name, work) => { names.push(name); return work(); } };
  let closed = 0;
  class Repo {
    readonly #name: string;
    readonly shown: string;
    constructor(name: string) { this.#name = name; this.shown = name; }
    async info() { return { name: this.#name }; }
    async createToken(scope: string) { throw Object.assign(new Error(`no ${scope}`), { code: "NOT_FOUND" }); }
    [Symbol.dispose]() { closed++; }
  }
  const binding = timedCalls(calls, "artifacts", { get: async (name: string) => new Repo(name) }, { get: "artifacts" });
  {
    using repo = await binding.get("app");
    assert.deepEqual(await repo.info(), { name: "app" });
    assert.equal(repo.shown, "app");
    await assert.rejects(repo.createToken("write"), { code: "NOT_FOUND" });
  }
  assert.equal(closed, 1);
  assert.deepEqual(names, ["artifacts.get", "artifacts.info", "artifacts.createToken"], "never what a call was given");
});

test("the log says when each call started and how long it took", () => {
  assert.deepEqual(callLines([{ name: "b", where: "worker", start: 1200, end: 1300 }, { name: "a", where: "worker", start: 1000, end: 1250 }], 1000),
    ["0 +250 a", "200 +100 b"]);
});
