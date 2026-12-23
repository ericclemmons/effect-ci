// A hotfix lands while branches use every Container: main's checks get the next free ones. The host's real runs
// (EffectCIWorkflow) and its real Object (Host) here; the platform under them is simulated, so no Docker.
import assert from "node:assert/strict";
import test from "node:test";
import { Host, run } from "./standalone-run.test-support.ts";

const repository = "https://0db135ec469e2f216fcea26426f29755.artifacts.cloudflare.net/git/acme/app.git";
const artifacts = { get: async () => ({ info: async () => ({ defaultBranch: "main" }),
  createToken: async () => ({ plaintext: "read" }), revokeToken: async () => true, [Symbol.dispose]() {} }) };

/** A host of two Containers. Each run has two checks, `check-a` and `check-b`, which take one each until `drain` ends them. */
const busyHost = () => {
  const values = new Map<string, unknown>(), told = new Map<string, () => void>(), running = new Map<string, () => void>();
  const order: string[] = [], runs: Promise<{ readonly failure?: unknown }>[] = [];
  let most = 0;
  const event = (key: string) => new Promise<void>(resolve => told.set(key, resolve));
  const waits = new Map<string, Promise<void>>();
  const waiting = (key: string) => waits.get(key) ?? waits.set(key, event(key)).get(key)!;
  const real = new Host({
    storage: {
      get: async (key: string) => structuredClone(values.get(key)),
      put: async (key: string | object, value?: unknown) => { for (const [name, entry] of typeof key === "string" ? [[key, value] as const] : Object.entries(key)) values.set(name, structuredClone(entry)); },
      delete: async (key: string) => values.delete(key), list: async () => new Map(), setAlarm: async () => {}, deleteAlarm: async () => {},
    },
    exports: { EffectCIWorkflow: { get: async (id: string) => ({ sendEvent: async ({ type }: { type: string }) => { void waiting(`${id} ${type}`); told.get(`${id} ${type}`)!(); } }) } },
  }, { EFFECT_CI_MAX_CONTAINERS: "2" });
  // One call at a time, as an Object takes them.
  let last: Promise<unknown> = Promise.resolve();
  const object = new Proxy({}, { get: (_, method: string) => method === "then" ? undefined
    : (...args: unknown[]) => { const call = last.then(() => real[method](...args)); last = call.catch(() => {}); return call; } });
  const until = async (what: string, done: () => Promise<boolean> | boolean) => {
    for (const at = Date.now(); !await done(); await new Promise(resolve => setTimeout(resolve, 5)))
      if (Date.now() - at > 10_000) assert.fail(`${what}: ${JSON.stringify({ order, budget: await real.inspect() })}`);
  };
  const asked = async () => { const { leases, waiting } = await real.inspect(); return Object.keys(leases).length + waiting.length; };
  return {
    real, order, until,
    /** Starts a run, and waits until its two checks have a Container or a place in the queue. */
    push: async (id: string, payload: object) => {
      const before = await asked();
      runs.push(run({ repository, revision: "a".repeat(40), ...payload }, {
        environment: { EFFECT_CI_ARTIFACTS_NAMESPACE: "acme", ARTIFACTS: artifacts },
        object: name => name === "Host" ? object : undefined,
        onSlot: type => waiting(`${id} ${type}`),
        onLaunch: async launch => {
          const check = `${id} ${launch.stepId}`, done = { exitCode: 0, stdout: "", stderr: "" };
          // Its next commands run in the same Container.
          if (order.includes(check)) return done;
          order.push(check);
          most = Math.max(most, running.size + 1);
          await new Promise<void>(resolve => running.set(check, resolve));
          return done;
        },
      }, id));
      await until(`${id} asks`, async () => await asked() === before + 2);
    },
    /** Ends the checks one at a time, the longest running first: what started, in order, and the most at once. */
    drain: async () => {
      await until("the first checks run", () => running.size === 2);
      for (let ended = 0; ended < runs.length * 2; ended++) {
        await until("a check runs", () => running.size > 0);
        const [check, end] = [...running][0]!, started = order.length;
        running.delete(check); end();
        if (started < runs.length * 2) await until("the next one starts", () => order.length > started);
      }
      for (const { failure } of await Promise.all(runs)) assert.equal(failure, undefined);
      const { leases, waiting } = await real.inspect();
      assert.deepEqual({ leases, waiting }, { leases: {}, waiting: [] });
      return { order: order.map(check => check.split(" ")[0]), most };
    },
  };
};
const branch = (name: string) => ({ ref: `refs/heads/${name}` });
const twice = (...ids: ReadonlyArray<string>) => ids.flatMap(id => [id, id]);

test("a commit waiting to land on main goes before every branch that waits, and the branches keep their order", { timeout: 60_000 }, async () => {
  const host = busyHost();
  for (const id of ["one", "two", "three"]) await host.push(id, branch(id));
  await host.push("hotfix", { ref: `refs/effect-ci/queue/main/${"b".repeat(40)}`, revision: "b".repeat(40), queue: { base: "main" } });
  await host.push("next", { ref: `refs/effect-ci/queue/main/${"c".repeat(40)}`, revision: "c".repeat(40), queue: { base: "main" } });
  assert.deepEqual(await host.drain(), { order: twice("one", "hotfix", "next", "two", "three"), most: 2 });
});

test("so does main's run of what landed; a run that only says it is main's waits its turn", { timeout: 60_000 }, async () => {
  const host = busyHost(), landed = "b".repeat(40);
  await host.real.setLanded("app", "main", landed);
  for (const id of ["one", "two"]) await host.push(id, branch(id));
  await host.push("claims", { ref: "refs/heads/main", revision: "c".repeat(40) });
  await host.push("landed", { ref: "refs/heads/main", revision: landed });
  assert.deepEqual(await host.drain(), { order: twice("one", "landed", "two", "claims"), most: 2 });
});
