import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { execFileSync, spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderTimeline, timelineOf } from "../../../packages/cli/src/profile.ts";
import { BranchState, branchSupersede } from "../../../packages/cloudflare/src/branch-supersede.ts";
import { timedSetup } from "../../../packages/cloudflare/src/setup-times.ts";
import { makeCommandStepExecutor } from "../../../packages/cloudflare/src/command-step.ts";

// Exercise the actual provider class. Only the platform container/storage are
// simulated: Node cannot construct a Cloudflare Container or force its failure.
const require = createRequire(import.meta.url);
const plugin = realpathSync(new URL("../node_modules/@cloudflare/vite-plugin", import.meta.url));
const { build } = require(require.resolve("esbuild", { paths: [plugin] }));
const compiled = await build({
  stdin: {
    resolveDir: new URL(".", import.meta.url).pathname,
    contents: 'export { WorkspaceContainer, makeRunner } from "@effect-ci/cloudflare"; export { WorkspaceContainer as NativeWorkspaceContainer } from "./monorepo-container.ts"; export { runPromise, gen } from "effect/Effect"; export { Workspace, Source, workflow, step, runPromise as runWorkflow } from "@effect-ci/ci";',
    loader: "ts",
  },
  bundle: true, write: false, format: "esm", platform: "node", target: "esnext",
  plugins: [{ name: "platform-fixture", setup(b: any) {
    b.onResolve({ filter: /^cloudflare:workers$/ }, () => ({ path: "workers", namespace: "fixture" }));
    b.onLoad({ filter: /.*/, namespace: "fixture" }, () => ({ contents: `
      export class DurableObject { constructor(ctx,env){this.ctx=ctx;this.env=env;} }
      export class WorkerEntrypoint extends DurableObject {}
      export class WorkflowEntrypoint extends DurableObject {}
      export const tracing={startSpan:()=>({spanContext(){},setAttribute(){},end(){}}),withActiveSpan:(_,work)=>work()};
    ` }));
  } }],
});
const { WorkspaceContainer, NativeWorkspaceContainer, makeRunner, runPromise, gen, Workspace, Source, workflow, step, runWorkflow } = await import("data:text/javascript;base64," + Buffer.from(compiled.outputFiles[0].text).toString("base64"));
const revision = { id: "checkout", name: "checkout-workspace", size: 1 };

test("recorded execution can be pending during workspace startup without treating a not-yet-started VM as lost", async () => {
  const stored = new Map<string, unknown>(), background: Promise<unknown>[] = [];
  let finish!: (value: unknown) => void;
  const preparation = new Promise(resolve => { finish = resolve; });
  class Preparing extends WorkspaceContainer {
    constructor(ctx: any) { super(ctx, {}); }
    supportsRecordedCommand() { return true; }
    execute() { return preparation; }
  }
  const ctx = { container: { running: false, exec: async () => ({ output: async () => ({ exitCode: 0 }) }) },
    storage: { list: async () => new Map(), get: async (key: string) => stored.get(key), put: async (key: string, value: unknown) => { stored.set(key, value); } },
    blockConcurrencyWhile: (f: () => Promise<unknown>) => f(), waitUntil: (p: Promise<unknown>) => { background.push(p); } };
  try {
    await new Preparing(ctx).launchRecordedCommand('startup', ['test', '/workspace', 'test']);
    assert.deepEqual(await new Preparing(ctx).recordedCommandResult('startup', ['test', '/workspace', 'test']), { state: 'pending' });
  } finally { finish({ exitCode: 0, stdout: '', stderr: '' }); await Promise.all(background); }
});

/** A check's own Object, its storage and Container simulated. `broken`: how many starts fail. */
const forked = (broken = 0) => {
  const events: string[] = [], stored = new Map<string, any>(), background: Promise<unknown>[] = [];
  const container = { running: false, images: {}, start({ image }: { image: string }) { if (broken-- > 0) throw Error("no machine"); this.running = true; events.push(`start ${image}`); },
    async destroy(reason: string) { if (this.running) events.push(`stop: ${reason}`); this.running = false; for (const checkout of going.splice(0)) checkout.reject(Error("its Container stopped")); },
    exec: async () => ({ output: async () => ({ exitCode: 0, stdout: new Uint8Array(), stderr: new Uint8Array() }) }) };
  /** The checkouts that wait to be finished, once `hold` is on. */
  const going: Array<{ readonly resolve: () => void; readonly reject: (error: Error) => void }> = [], hold = { on: false };
  const keys = (key: string | string[]) => [key].flat();
  class Forked extends WorkspaceContainer {
    constructor() { super({ container, exports: {}, waitUntil: (p: Promise<unknown>) => { background.push(p); }, blockConcurrencyWhile: (f: () => Promise<unknown>) => f(),
      storage: { list: async () => new Map(), get: async (key: string) => stored.get(key), put: async (key: string, value: unknown) => { stored.set(key, value); },
        delete: async (key: string | string[]) => { for (const each of keys(key)) stored.delete(each); return true; }, setAlarm: async () => {}, deleteAlarm: async () => {}, sync: async () => {} } }, {}); }
    // The start a real one makes when there is no Container, then git.
    async checkOut(_repository: string, revision: string, _folder: unknown, options: any, token?: string) {
      await (this as any).ensureRunning(options);
      events.push(`checkout ${revision[0]} in ${options.image}${token ? "" : " without a token"}`);
      if (hold.on) await new Promise<void>((resolve, reject) => { going.push({ resolve, reject }); });
    }
  }
  const at = ["live:1", "https://example.invalid/r.git", "a".repeat(40)] as const;
  return { object: new Forked(), restarted: () => new Forked(), events, stored, at, going, hold, settled: () => Promise.all(background) };
};

test("a Container a push started is the one its run gets; without a run it stops after a minute, and starts again if the run still comes", async () => {
  const taken = forked();
  await taken.object.startAhead(...taken.at, { image: "one" }, 60_000);
  await taken.object.startAhead(...taken.at, { image: "one" }, 60_000);
  assert.deepEqual(taken.events, ["start one"]);
  assert.ok(taken.stored.get("stopBy").at > Date.now() + 50_000);
  await taken.object.startFork(...taken.at, { image: "one" });
  assert.equal(taken.stored.has("stopBy"), false, "its run has it");
  await taken.object.alarm();
  assert.deepEqual(taken.events, ["start one"]);

  const late = forked();
  await late.object.startAhead(...late.at, { image: "one" }, 0);
  await late.object.alarm();
  assert.deepEqual(late.events, ["start one", "stop: Its run never used it"]);
  await late.object.startFork(...late.at, { image: "one" });
  assert.equal(late.events.at(-1), "start one");
  assert.equal(late.stored.has("stopBy"), false);
});

test("a Container whose run never came stops at once; one a run took stays", async () => {
  for (const took of [false, true]) {
    const { object, events, stored, at, settled } = forked();
    await object.stopAhead("Its run didn't start");
    assert.deepEqual([events, stored.has("stopBy")], [[], false], "nothing was started");
    await object.startAhead(...at, { image: "one" }, 60_000);
    if (took) await object.startFork(...at, { image: "one" });
    await object.stopAhead("Its run didn't start");
    await settled();
    assert.deepEqual(events, took ? ["start one"] : ["start one", "stop: Its run didn't start"]);
  }
});

test("a finished check's Container stops once it stored its Vite+ results, and with none at once", async () => {
  const { object, events, stored, at, settled } = forked();
  await object.startFork(...at, { image: "one" });
  let end!: () => void;
  object.fills.push(() => new Promise<void>(resolve => { end = () => { events.push("stored one"); resolve(); }; }), async () => { throw Error("no store"); });
  await object.release("Check finished");
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(events, ["start one"]);
  assert.ok(stored.get("stopBy").at > Date.now() + 60_000, "a restart of the Object still stops it");
  end();
  await settled();
  assert.deepEqual(events, ["start one", "stored one", "stop: Check finished"], "one that fails keeps nothing running");
});

test("a check that stores its Vite+ results frees its slot once its Container stopped, after a restart too", async () => {
  const frees = { instance: "run", stepId: "test" };
  const none = forked();
  await none.object.startFork(...none.at, { image: "one" });
  assert.equal(await none.object.release("Check finished", frees), false, "with nothing to store, its run frees it");
  for (const restart of [false, true]) {
    const { object, restarted, events, stored, at, settled } = forked();
    await object.startFork(...at, { image: "one" });
    const freed = (each: any) => { each.freeSlot = async (instance: string, stepId: string) => { events.push(`free ${instance} ${stepId}`); }; return each; };
    let end!: () => void;
    freed(object).fills.push(() => new Promise<void>(resolve => { end = resolve; }));
    assert.equal(await object.release("Check finished", frees), true);
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.deepEqual(events, ["start one"], "it holds its slot");
    if (restart) {
      stored.set("stopBy", { ...stored.get("stopBy"), at: Date.now() });
      await freed(restarted()).alarm();
    } else { end(); await settled(); }
    assert.deepEqual(events, ["start one", "stop: Check finished", "free run test"]);
    end();
  }
});

test("a check's Object doesn't look for the commit its checkout starts from before the push has", async () => {
  const { object, at } = forked(), asked: string[] = [];
  Object.assign(object, { gitPackCache: () => ({ has: async () => false, take: async () => undefined, put: async () => {}, release: async () => {} }), prepareQuestions: async () => { asked.push("what changed"); },
    async *checkoutAncestors() { asked.push("ancestors"); } });
  await object.startAhead(...at, { image: "one" }, 60_000);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(asked, ["what changed"]);
  await object.startFork(...at, { image: "one" });
  await object.checkoutAhead(...at, undefined, { image: "one" });
  assert.deepEqual(asked, ["what changed"], "its run has it");
  await object.checkoutFork(...at, "/workspace/repository", { image: "one" }, "token");
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual([...new Set(asked)], ["what changed", "ancestors"]);
  assert.equal(asked.filter(each => each === "what changed").length, 1);
});

test("a Container a push started from something else than its run would is replaced, after the Object's restart too", async () => {
  for (const restart of [false, true]) {
    const { object, restarted, events, at } = forked();
    await object.startAhead(...at, { image: "one" }, 60_000);
    await (restart ? restarted() : object).startFork(...at, { image: "two" });
    assert.deepEqual(events, ["start one", "stop: Its run starts from something else", "start two"]);
  }
});

test("a push starts nothing for a check that started or ended, and its failed start is the run's to try again", async () => {
  const over = forked();
  await over.object.release("Check finished");
  await over.settled();
  await over.object.startAhead(...over.at, { image: "one" }, 60_000);
  assert.deepEqual(over.events, []);

  const running = forked();
  await running.object.startFork(...running.at, { image: "one" });
  await running.object.startAhead(...running.at, { image: "two" }, 60_000);
  assert.deepEqual(running.events, ["start one"]);
  assert.equal(running.stored.has("stopBy"), false);

  const failed = forked(1);
  await assert.rejects(failed.object.startAhead(...failed.at, { image: "one" }, 60_000), /no machine/);
  await failed.settled();
  await failed.object.startFork(...failed.at, { image: "one" });
  assert.deepEqual(failed.events, ["start one"]);
});

/** What a push does, then what its run asks before its first command. */
type Fork = ReturnType<typeof forked>;
const early = async ({ object, at }: Fork) => { await object.startAhead(...at, { image: "one" }, 60_000); return { checkout: object.checkoutAhead(...at, undefined, { image: "one" }, "token") }; };
const takes = async ({ at }: Fork, object: Fork["object"], image = "one") => {
  await object.startFork(...at, { image });
  if (!await object.hasForkCheckout(...at, "/workspace/repository", { image })) await object.checkoutFork(...at, "/workspace/repository", { image }, "token");
};
const tick = () => new Promise(resolve => setTimeout(resolve, 5));

test("a push's checkout is the one its run uses, finished or still going, after the Object's restart too", async () => {
  for (const restart of [false, true]) {
    const fork = forked();
    await (await early(fork)).checkout;
    assert.equal(fork.stored.has("forkCheckout"), false, "its run writes that down");
    await takes(fork, restart ? fork.restarted() : fork.object);
    assert.deepEqual(fork.events, ["start one", "checkout a in one"]);
    assert.equal(fork.stored.get("forkCheckout"), fork.at[0]);
    assert.deepEqual(["early", "ahead", "stopBy", "workingMutation"].filter(key => fork.stored.has(key)), []);
    assert.ok(!JSON.stringify([...fork.stored]).includes("token"));
  }
  const going = forked();
  going.hold.on = true;
  const { checkout } = await early(going), taking = takes(going, going.object);
  await tick();
  assert.deepEqual(going.events, ["start one", "checkout a in one"]);
  going.going[0]!.resolve();
  await Promise.all([checkout, taking]);
  assert.deepEqual(going.events, ["start one", "checkout a in one"]);
});

test("a push's checkout that didn't finish is never gone on with: its run gets a fresh Container", async () => {
  const fresh = ["start one", "checkout a in one", "stop: Its early checkout didn't finish", "start one", "checkout a in one"];
  // The Object restarted: the Container and its git may still be going.
  const restarted = forked();
  restarted.hold.on = true;
  void (await early(restarted)).checkout.catch(() => undefined);
  await tick();
  restarted.hold.on = false;
  await takes(restarted, restarted.restarted());
  assert.deepEqual(restarted.events, fresh);

  const failed = forked();
  failed.hold.on = true;
  const { checkout } = await early(failed);
  await tick();
  failed.going.splice(0)[0]!.reject(Error("git fetch failed"));
  await assert.rejects(checkout, /git fetch failed/);
  failed.hold.on = false;
  await takes(failed, failed.object);
  assert.deepEqual(failed.events, fresh);

  const slow = forked();
  slow.hold.on = true;
  (slow.object as any).earlyTimeout = 10;
  const late = (await early(slow)).checkout.catch((error: Error) => error.message);
  await tick();
  slow.hold.on = false;
  await takes(slow, slow.object);
  assert.deepEqual(slow.events, fresh);
  assert.equal(await late, "its Container stopped");
  assert.equal(slow.stored.get("forkCheckout"), slow.at[0]);

  // Another folder than its run's.
  const other = forked();
  await other.object.startAhead(...other.at, { image: "one" }, 60_000);
  await other.object.checkoutAhead(...other.at, "/elsewhere", { image: "one" }, "token");
  await takes(other, other.object);
  assert.deepEqual(other.events, fresh);
});

test("a push's checkout in another image than its run's ends with that Container, and says nothing about the next", async () => {
  const fork = forked();
  fork.hold.on = true;
  const refused = assert.rejects((await early(fork)).checkout, /its Container stopped/);
  await tick();
  await fork.object.startFork(...fork.at, { image: "two" });
  await refused;
  assert.equal(fork.stored.has("early"), false);
  fork.hold.on = false;
  await takes(fork, fork.object, "two");
  assert.deepEqual(fork.events, ["start one", "checkout a in one", "stop: Its run starts from something else", "start two", "checkout a in two"]);
});

test("a push's checkout starts no Container: not one its run released, nor one that waited a minute; the next commit's begins empty", async () => {
  const replaced = forked();
  await replaced.object.startAhead(...replaced.at, { image: "one" }, 60_000);
  await replaced.object.release("Check finished");
  await replaced.settled();
  await replaced.object.checkoutAhead(...replaced.at, undefined, { image: "one" }, "token");
  await replaced.object.startAhead(...replaced.at, { image: "one" }, 60_000);
  assert.deepEqual(replaced.events, ["start one", "stop: Check finished"]);

  // Its run came first, and checks out itself.
  const taken = forked();
  await taken.object.startAhead(...taken.at, { image: "one" }, 60_000);
  await taken.object.startFork(...taken.at, { image: "one" });
  await taken.object.checkoutAhead(...taken.at, undefined, { image: "one" }, "token");
  assert.deepEqual(taken.events, ["start one"]);

  const during = forked();
  during.hold.on = true;
  const refused = assert.rejects((await early(during)).checkout, /its Container stopped/);
  await tick();
  await during.object.release("Replaced");
  await during.settled();
  await refused;
  assert.deepEqual(during.events, ["start one", "checkout a in one", "stop: Replaced"]);
  assert.notEqual(during.stored.get("early")?.done, true);

  const late = forked();
  await late.object.startAhead(...late.at, { image: "one" }, 0);
  await late.object.alarm();
  await assert.rejects(late.object.checkoutAhead(...late.at, undefined, { image: "one" }, "token"), /gone/);
  assert.deepEqual(late.events, ["start one", "stop: Its run never used it"]);

  // The next commit's run has another Object: nothing of the last one is in its storage, and its Container is its own.
  const next = forked();
  await takes(next, next.object);
  assert.deepEqual(next.events, ["start one", "checkout a in one"]);
});

test("a fork's start returns when its Container answers; its checkout waits for the setup, starting nothing twice", async () => {
  const events: string[] = [], stored = new Map<string, unknown>(), background: Promise<unknown>[] = [];
  let finishSetup!: () => void;
  const setup = new Promise<void>(resolve => { finishSetup = resolve; });
  const container = { running: false, images: {}, start() { this.running = true; events.push("start"); },
    exec: async (argv: string[]) => ({ output: async () => {
      if (argv.includes("the setup")) { await setup; events.push("setup done"); }
      return { exitCode: 0, stdout: new Uint8Array(), stderr: new Uint8Array() };
    } }) };
  class Forking extends WorkspaceContainer {
    constructor() { super({ container, exports: {}, waitUntil: (p: Promise<unknown>) => { background.push(p); }, blockConcurrencyWhile: (f: () => Promise<unknown>) => f(),
      storage: { list: async () => new Map(), get: async (key: string) => stored.get(key), put: async (key: any, value: unknown) => { stored.set(key, value); }, delete: async () => true } }, {}); }
    async checkOut() { events.push("checkout"); }
  }
  const fork = new Forking();
  const options = { setupCommand: "the setup" };
  await fork.startFork("live:1", "https://example.invalid/r.git", "a".repeat(40), options);
  assert.deepEqual(events, ["start"]);
  const checkedOut = fork.checkoutFork("live:1", "https://example.invalid/r.git", "a".repeat(40), undefined, options);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(events, ["start"]);
  finishSetup();
  await checkedOut;
  assert.deepEqual(events, ["start", "setup done", "checkout"]);
  // What it did, for `--profile`; taken once.
  const names = () => (fork as any).spans.take().map((span: { name: string }) => span.name);
  assert.deepEqual(names(), ["container.start (includes image pull)", "measure the machine"]);
  assert.deepEqual(names(), []);
  await Promise.all(background);
});

/** A Container Object whose Container is this machine: `bin` first on its PATH. */
const realShellFork = (bin: string, stored: Map<string, unknown>, background: Promise<unknown>[], supersede?: unknown, notified?: (outcome: any) => void) => {
  const container = { running: false, images: {}, start() { this.running = true; }, setInactivityTimeout: async () => {},
    exec: async (argv: string[], options: { cwd?: string; env?: Record<string, string> } = {}) => {
      const output = new Promise<any>((resolve, reject) => {
        const child = spawn(argv[0]!, argv.slice(1).map(part => part === "/proc/sys/kernel/random/boot_id" ? join(bin, "boot") : part), { cwd: options.cwd, env: { ...process.env, ...options.env, PATH: `${bin}:${process.env.PATH}` }, stdio: ["ignore", "pipe", "pipe"] });
        const out: Buffer[] = [], err: Buffer[] = [];
        child.stdout.on("data", bytes => out.push(bytes)); child.stderr.on("data", bytes => err.push(bytes));
        child.on("error", reject); child.on("close", exitCode => resolve({ exitCode, stdout: Buffer.concat(out), stderr: Buffer.concat(err) }));
      });
      return { output: () => output };
    } };
  return new (class extends WorkspaceContainer { constructor(ctx: any) { super(ctx, {}); } async notifyRun(_run: string, _type: string, outcome: unknown) { notified?.(outcome); } async checkSupersede() { return supersede; } secretValues() { return ["hunter2-hunter2"]; } })({ container, exports: {}, id: "fork",
    waitUntil: (p: Promise<unknown>) => { background.push(p); }, blockConcurrencyWhile: (f: () => Promise<unknown>) => f(),
    storage: { list: async () => new Map(), get: async (key: string) => stored.get(key), delete: async () => true, sync: async () => {}, getAlarm: async () => null, setAlarm: async () => {}, deleteAlarm: async () => {},
      put: async (key: any, value: unknown) => { if (typeof key === "string") stored.set(key, value); else for (const [k, v] of Object.entries(key)) stored.set(k, v); } } }) as any;
};

test("a check's machine start, setup items and Git commands each have a time in ci push --profile, and none holds an address, a token or output", async t => {
  const root = await mkdtemp(join(tmpdir(), "effect-ci-check-times-")), source = join(root, "source"), workspace = join(root, "workspace"), bin = join(root, "bin");
  const stored = new Map<string, unknown>(), background: Promise<unknown>[] = [];
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd: source, encoding: "utf8" }).trim();
  await mkdir(source); await mkdir(bin);
  // GNU date, which a Mac hasn't.
  await writeFile(join(bin, "date"), `#!/bin/sh\necho "\${1#+}" | sed "s/%s%3N/$(perl -MTime::HiRes=time -e 'printf "%d", time * 1000')/"\n`, { mode: 0o755 });
  await writeFile(join(bin, "nproc"), "#!/bin/sh\necho 4\n", { mode: 0o755 });
  git("init", "-q"); await writeFile(join(source, "a.txt"), "a"); git("add", "."); git("commit", "-qm", "first");
  const fork = realShellFork(bin, stored, background);
  try {
    const options = { loginShell: false, setupCommand: timedSetup([["apt-get install git", "sleep 0.2; echo SECRET"], ["npm install --global pnpm", "sleep 0.3"]]) }, began = Date.now();
    await fork.startFork("live:1", source, git("rev-parse", "HEAD"), options);
    await fork.checkoutFork("live:1", source, git("rev-parse", "HEAD"), workspace, options);
    const spans = await fork.launchCheck({ id: "one", instance: "run-1", command: "echo SECRET", cwd: workspace, stepId: "test", root: workspace }, undefined, undefined, options);
    const launched = Date.now();
    await Promise.all(background);
    assert.equal(await readFile(join(workspace, "a.txt"), "utf8"), "a");
    for (const name of ["container.start (includes image pull)", "apt-get install git", "npm install --global pnpm", "git init", "git fetch --no-tags --depth=1", "git checkout --force FETCH_HEAD", "git clean -ffdx"])
      assert.equal(spans.filter((span: any) => span.name === name).length, 1, `${name} in ${JSON.stringify(spans)}`);
    const { machine } = spans.find((span: any) => span.machine);
    assert.deepEqual([machine.cpus, machine.size, machine.from], [4, "standard-4", "its image, nothing prepared"]);
    assert.ok(!JSON.stringify(spans).includes("SECRET") && !JSON.stringify(spans).includes(root));
    const timeline = timelineOf([{ id: "run-1", events: [{ type: "step_started", timestamp: began, stepName: 'file:["test",1,"read"]-1' },
      { type: "step_completed", timestamp: launched, stepName: 'command:["test",1]:launch-1', output: { spans } }] }]);
    t.diagnostic(renderTimeline(timeline, { leastMs: 10 }));
    // From the first setup item on, one call follows the other. (Before it, the stand-in for `date` starts.)
    const from = timeline.rows.find(row => row.name === "apt-get install git")!.startMs;
    const gaps = timeline.rows.filter(row => row.uncovered && row.startMs >= from).reduce((sum, row) => sum + row.endMs - row.startMs, 0);
    assert.ok(gaps < (timeline.totalMs - from) / 2, renderTimeline(timeline, { leastMs: 0 }));
  } finally { await Promise.all(background); await rm(root, { recursive: true, force: true }); }
});

test("what runs inside a check's ci run is in ci profile: each command as the output shows it, the host's own work around it, and no secret", { timeout: 120_000 }, async t => {
  const root = realpathSync(await mkdtemp(join(tmpdir(), "effect-ci-inside-"))), source = join(root, "source"), bin = join(root, "bin"), stored = new Map<string, unknown>(), background: Promise<unknown>[] = [];
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd: source, encoding: "utf8" }).trim();
  await mkdir(join(source, ".agents"), { recursive: true }); await mkdir(bin);
  await writeFile(join(bin, "date"), `#!/bin/sh\necho "\${1#+}" | sed "s/%s%3N/$(perl -MTime::HiRes=time -e 'printf "%d", time * 1000')/"\n`, { mode: 0o755 });
  await writeFile(join(bin, "boot"), "this-machine");
  // In the tracer's place: it runs the command, and traces nothing.
  await writeFile(join(bin, "tracer"), `#!/bin/sh\nwhile [ "$1" != /bin/sh ]; do shift; done; exec "$@"\n`, { mode: 0o755 });
  await writeFile(join(source, "package.json"), '{"type":"module"}'); await writeFile(join(source, ".gitignore"), ".effect-ci\n");
  await writeFile(join(source, ".agents/ci.ts"), `import * as CI from ${JSON.stringify(new URL("../../../packages/ci/src/index.ts", import.meta.url).href)}
export const build = CI.step("build", function* () { const w = yield* CI.workspace; yield* w.exec("sleep 0.5; echo [$EFFECT_CI_CALLS] hunter2-hunter2 >&2"); yield* w.exec(": " + "x".repeat(188) + " hunter2-hunter2") })
export default CI.on(["Push"], build)\n`);
  git("init", "-q", "-b", "main"); git("add", "-A"); git("commit", "-qm", "first");
  const commit = git("rev-parse", "HEAD"), objects = new Map<string, any>();
  const memory = () => { const kept = new Map<string, any>(); return { get: async (key: string) => kept.get(key), delete: async () => true, list: async ({ prefix = "" } = {}) => new Map([...kept].filter(([key]) => key.startsWith(prefix))),
    put: async (key: any, value: unknown) => { for (const [k, v] of typeof key === "string" ? [[key, value]] : Object.entries(key)) kept.set(k as string, v); } } as any; };
  const namespace = { getByName: (name: string) => objects.get(name) ?? objects.set(name, Object.assign(new BranchState(memory()), { watch: async () => {}, unwatch: async () => {} })).get(name) } as any;
  const supersede = { ...branchSupersede({ namespace, repository: "r", ref: "refs/heads/feature", revision: commit, defaultBranch: "main", environment: "image", tracer: join(bin, "tracer"), changes: async () => { throw Error("no newer commit"); } } as any)! };
  const id = crypto.randomUUID();
  let outcome: any;
  const fork = realShellFork(bin, stored, background, supersede, sent => { outcome = sent; });
  try {
    const began = Date.now(), cli = realpathSync(new URL("../../../packages/cli/src/effect-ci.ts", import.meta.url));
    await fork.container().start();
    await fork.launchCheck({ id, instance: "run-1", cwd: source, stepId: "build", root: source, supersede: { run: "run-1", commit, context: null },
      command: `# effect-ci run build\nEFFECT_CI_NO_LOCAL=1 EFFECT_CI_HOST_WORKSPACE=1 '${process.execPath}' '${cli}' run build --format=text` }, undefined, undefined, { loginShell: false });
    await Promise.all(background);
    assert.equal(outcome?.exitCode, 0, JSON.stringify(outcome));
    assert.deepEqual(outcome.because, { reason: "first-run" }, "its run hears why it ran");
    assert.match(outcome.stdout + outcome.stderr, /\[\] /, "the project's command doesn't see where its times go");
    const timeline = timelineOf([{ id: "run-1", events: [
      { type: "wait_started", timestamp: began, stepName: 'command:["build",1]:result-1' }, { type: "wait_completed", timestamp: Date.now(), stepName: 'command:["build",1]:result-1' },
      { type: "step_completed", timestamp: Date.now(), stepName: 'command:["build",1]:launch-1', output: { exec: "ci run build", spans: [] } },
      { type: "step_completed", timestamp: Date.now(), stepName: 'check:"build"-1', output: { check: "build", result: "passed", spans: outcome.calls } }] }]);
    t.diagnostic(renderTimeline(timeline, { leastMs: 10 }));
    const inside = timeline.rows.filter(row => row.inside);
    for (const name of ["git ls-files --others", "node: load ci", "import ci.ts", "$ sleep 0.5; echo [$EFFECT_CI_CALLS] [REDACTED] >&2", "node: what it read", "container.exec", "read its result back"])
      assert.equal(inside.filter(row => row.name === name).length, 1, `${name} in ${JSON.stringify(inside.map(row => row.name))}`);
    const own = inside.find(row => row.name.startsWith("$ sleep"))!;
    assert.ok(own.endMs - own.startMs >= 500 && timeline.rows.find(row => row.name === "ci run build")?.split);
    assert.ok(inside.some(row => row.name.startsWith("$ : xxx")));
    assert.ok(!JSON.stringify(outcome.calls).includes("hunter2"), "also of one where a long line is cut");
  } finally { await Promise.all(background); await rm(`/tmp/effect-ci-check-${id}`, { recursive: true, force: true }); await rm(root, { recursive: true, force: true }); }
});

// A Container nobody stops bills on and holds back the host's cap.
test("a released Container stops though its Object restarts, its destroy fails, or it is still starting; its run waits for none of it", async () => {
  for (const trouble of ["restart", "failure", "starting"] as const) {
    const stored = new Map<string, unknown>(), background: Promise<unknown>[] = [];
    let alarm: number | null = null, refused = 0, answered!: () => void, destroying = true;
    const slowSetup = new Promise<void>(resolve => { answered = resolve; });
    const container = { running: trouble !== "starting", images: {}, start() { this.running = true; },
      exec: async (argv: string[]) => ({ output: async () => { if (argv.includes("the setup")) await slowSetup; return { exitCode: 0, stdout: new Uint8Array(), stderr: new Uint8Array() }; } }),
      async destroy() {
        // The Object restarts while its first destroy is on its way.
        if (trouble === "restart" && destroying) { destroying = false; return new Promise<void>(() => {}); }
        if (trouble === "failure" && !refused++) throw new Error("internal error");
        this.running = false;
      } };
    const object = () => new (class extends WorkspaceContainer { constructor(ctx: any) { super(ctx, {}); this.stopTimeout = 1_000; } })({ container, exports: {},
      waitUntil: (p: Promise<unknown>) => { background.push(p); }, blockConcurrencyWhile: (f: () => Promise<unknown>) => f(),
      storage: { list: async () => new Map(), get: async (key: string) => stored.get(key), delete: async (key: any) => { for (const k of [key].flat()) stored.delete(k); },
        put: async (key: any, value: unknown) => { stored.set(key, value); }, getAlarm: async () => alarm, setAlarm: async (at: number) => { alarm = at; }, deleteAlarm: async () => { alarm = null; } } }) as any;
    let fork = object();
    if (trouble === "starting") await fork.startFork("live:1", "https://example.invalid/r.git", "a".repeat(40), { setupCommand: "the setup" });
    await fork.release("Check finished");
    assert.equal(container.running, true, "the run did not wait for the destroy");
    if (trouble === "starting") answered();
    if (trouble === "restart") fork = object();
    else await Promise.all(background);
    if (trouble !== "starting") { assert.ok(alarm, "an alarm will stop it"); await fork.alarm(); }
    assert.equal(container.running, false, trouble);
    assert.equal(alarm, null, "and the Object sleeps");
  }
});

test("a Container Cloudflare never stops is asked again ever later, then its Object gives up, says so and sleeps", async t => {
  for (const trouble of ["refuses", "hangs"] as const) {
    const stored = new Map<string, unknown>(), background: Promise<unknown>[] = [], waits: number[] = [];
    const errors = t.mock.method(console, "error", () => {});
    t.mock.method(console, "warn", () => {});
    let alarm: number | null = null, destroys = 0;
    const container = { running: true, images: {}, destroy() { destroys++; return trouble === "refuses" ? Promise.reject(new Error("internal error")) : new Promise<void>(() => {}); } };
    const fork = new (class extends WorkspaceContainer { constructor(ctx: any) { super(ctx, {}); this.stopTimeout = 5; } })({ container, exports: {},
      waitUntil: (p: Promise<unknown>) => { background.push(p); }, blockConcurrencyWhile: (f: () => Promise<unknown>) => f(),
      storage: { list: async () => new Map(), get: async (key: string) => stored.get(key), delete: async (key: any) => { for (const k of [key].flat()) stored.delete(k); },
        put: async (key: any, value: unknown) => { stored.set(key, value); }, getAlarm: async () => alarm, setAlarm: async (at: number) => { alarm = at; }, deleteAlarm: async () => { alarm = null; } } } as any) as any;
    await fork.release("Check finished");
    await Promise.all(background);
    while (alarm && waits.length < 20) { waits.push(Math.round((alarm - Date.now()) / 1000)); await fork.alarm(); }
    assert.deepEqual(waits, [10, 20, 40, 80, 160, 320], trouble);
    assert.equal(destroys, 7);
    assert.equal(alarm, null, "the Object sleeps, so Cloudflare stops the Container");
    assert.match(String(errors.mock.calls.at(-1)?.arguments[0]), /not stopped after 7 tries/);
    t.mock.restoreAll();
  }
});

test("the first checks after a deploy each run the host's setup; one other Container saves it, once, and no check waits", async () => {
  const objects = new Map<string, any>(), background: Promise<unknown>[] = [], events: string[] = [];
  const object = (name: string): any => {
    if (objects.has(name)) return objects.get(name);
    const stored = new Map<string, unknown>();
    const label = name.startsWith("provisioned") ? "saver" : name;
    const container = { running: false, images: {}, start(options: any) { this.running = true; events.push(label + (options.containerSnapshot ? " restores" : " starts")); },
      async destroy() { this.running = false; events.push(label + " stops"); },
      async snapshotContainer() { events.push(label + " snapshots"); return { id: "provisioned-1", size: 1, name: "provisioned" }; },
      exec: async (argv: string[]) => ({ output: async () => {
        if (argv.includes("the setup")) await new Promise(resolve => setTimeout(resolve, 3_100));
        return { exitCode: argv[0] === "test" ? 1 : 0, stdout: new Uint8Array(), stderr: new Uint8Array() };
      } }) };
    class Checking extends WorkspaceContainer { constructor(ctx: any) { super(ctx, {}); }
      async checkOut() { events.push(label + " checks out"); } }
    const made = new Checking({ container, exports: { WorkspaceContainer: { idFromName: (id: string) => id, get: object } },
      waitUntil: (p: Promise<unknown>) => { background.push(p); }, blockConcurrencyWhile: (f: () => Promise<unknown>) => f(),
      storage: { list: async () => new Map(), get: async (key: string) => stored.get(key), delete: async () => true, getAlarm: async () => null, setAlarm: async () => {}, deleteAlarm: async () => {},
        put: async (key: any, value: unknown) => { if (typeof key === "string") stored.set(key, value); else for (const [k, v] of Object.entries(key)) stored.set(k, v); } } });
    objects.set(name, made);
    return made;
  };
  const check = async (name: string) => {
    const args = ["live:1", "https://example.invalid/r.git", "a".repeat(40)] as const, options = { setupCommand: "the setup" };
    await object(name).startFork(...args, options);
    await object(name).checkoutFork(...args, undefined, options);
  };
  await Promise.all(["a", "b", "c"].map(check));
  assert.ok(!events.some(event => / snapshots/.test(event)), "no check waited for a snapshot: " + events.join(", "));
  while (background.length) await background.shift();
  assert.deepEqual(events.filter(event => event.startsWith("saver")), ["saver starts", "saver snapshots", "saver stops"]);
  await check("later");
  assert.ok(events.includes("later restores"), events.join(", "));
});

test("a replacement workspace DO retrieves the same command after losing its live exec connection", async () => {
  const root = await mkdtemp(join(tmpdir(), "effect-ci-replaced-execution-"));
  const boot = join(root, "boot"), effects = join(root, "effects");
  await writeFile(boot, "same-boot");
  const stored = new Map<string, any>(), background: Promise<unknown>[] = [];
  let commands = 0;
  let release!: () => void;
  let captured!: () => void;
  const ready = new Promise<void>(resolve => { captured = resolve; });
  const held = new Promise<void>(resolve => { release = resolve; });
  const container = { running: true, async exec(input: string[], options: { cwd?: string; env?: Record<string, string> } = {}) {
    const argv = [...input], business = argv[5] === "/proc/sys/kernel/random/boot_id" && argv.length > 6;
    if (argv[5] === "/proc/sys/kernel/random/boot_id") argv[5] = boot;
    if (business) commands++;
    const output = await new Promise<any>((resolve, reject) => {
      const child = spawn(argv[0]!, argv.slice(1), { cwd: options.cwd, env: { ...process.env, ...options.env }, stdio: ["ignore", "pipe", "pipe"] });
      const out: Buffer[] = [], err: Buffer[] = [];
      child.stdout.on("data", bytes => out.push(bytes)); child.stderr.on("data", bytes => err.push(bytes));
      child.on("error", reject); child.on("close", exitCode => resolve({ exitCode, stdout: Buffer.concat(out), stderr: Buffer.concat(err) }));
    });
    if (business) captured();
    return { output: async () => { if (business) await held; return output; } };
  } };
  const ctx = { container, storage: { list: async () => new Map(), get: async (key: string) => stored.get(key),
    put: async (key: string, value: unknown) => { stored.set(key, value); } },
    blockConcurrencyWhile: (f: () => Promise<unknown>) => f(),
    waitUntil: (p: Promise<unknown>) => { background.push(p); } };
  class Enrolled extends WorkspaceContainer {
    constructor(ctx: any, env: any) { super(ctx, env); }
    captureExecutionResult() { return true; }
    supportsRecordedCommand() { return true; }
  }
  const id = JSON.stringify(['test', 0]);
  const args = ['printf x >> effects; printf original; printf actual-error >&2; exit 7', root, 'test',
    undefined, undefined, root, { loginShell: false }];
  try {
    assert.equal(await new Enrolled(ctx, {}).launchRecordedCommand(id, args), true);
    await ready;
    const replacement = new Enrolled(ctx, {});
    const actual = await replacement.recordedCommandResult(id, args);
    assert.deepEqual(actual, { state: 'complete', result: { exitCode: 7, stdout: 'original', stderr: 'actual-error' } });
    assert.equal(await replacement.launchRecordedCommand(id, args), true);
    assert.equal(await readFile(effects, 'utf8'), 'x');
    assert.equal(commands, 1);
    await assert.rejects(replacement.recordedCommandResult(id, ['different', ...args.slice(1)]), /identity/);
    let connections = 0, launchCalls = 0;
    const runner = makeRunner({ workspaceId: 'replacement-run', repository: 'https://github.com/acme/project', revision: 'a'.repeat(40),
      durableCommands: true, targetDirectory: root, container: { loginShell: false },
      binding: { getByName() { connections++; const host = new Enrolled(ctx, {}); return {
        async launchRecordedCommand(...input: any[]) { launchCalls++; await host.launchRecordedCommand(...input); throw Error('lost RPC acknowledgement'); },
        recordedCommandResult: (...input: any[]) => host.recordedCommandResult(...input),
      }; } },
      step: { do: (_name: string, _policy: unknown, body: () => Promise<unknown>) => body(), sleep: async () => {} },
    });
    await assert.rejects(runPromise(runner.executor.execute({ command: args[0], commandIndex: 0, stepId: 'test',
      workspace: Workspace.remote('replacement-run', root), options: {}, onOutput() {} })),
    (error: any) => error._tag === 'CommandError' && error.exitCode === 7 && error.output.stderr === 'actual-error');
    assert.equal(launchCalls, 1); assert.ok(connections >= 3, 'runner acquires a fresh stub for reconciliation');
    assert.equal(commands, 1);
    release(); await Promise.all(background);
    const dummy = crypto.randomUUID();
    const bound = ['printf %s "$DEMO_KEY"; printf %s "$DEMO_KEY" >&2', ...args.slice(1)];
    const locked = new Enrolled(ctx, {});
    const oldExec = container.exec.bind(container);
    let checkedRecoveryFiles = false;
    container.exec = async (argv, options) => {
      const child = await oldExec(argv, options);
      if (argv.includes("--redact-env")) {
        const directory = stored.get("command-result:bound").directory;
        const streams = await Promise.all(["stdout", "stderr"].map(file => readFile(join(directory, file), "utf8")));
        checkedRecoveryFiles = streams.every(text => text === "[REDACTED]");
        const recovered = await new Enrolled(ctx, {}).recordedCommandResult("bound", bound);
        assert.ok(recovered.result?.stdout === "[REDACTED]" && recovered.result?.stderr === "[REDACTED]");
      }
      return child;
    };
    assert.equal(await locked.launchRecordedCommand("bound", bound, { DEMO_KEY: dummy }), true);
    await Promise.all(background);
    assert.ok(checkedRecoveryFiles);
    const retained = stored.get("command-result:bound");
    assert.ok(retained.result?.stdout === "[REDACTED]" && retained.result?.stderr === "[REDACTED]");
    assert.ok(!JSON.stringify([...stored]).includes(dummy));
    assert.equal(await locked.launchRecordedCommand("bound", bound, { DEMO_KEY: crypto.randomUUID() }), true);
    assert.equal(commands, 2);
    container.running = false;
    assert.deepEqual(await new Enrolled(ctx, {}).recordedCommandResult(id, args), actual,
      'the committed result remains available independently of the original DO or VM');
  } finally { release(); await Promise.all(background); await rm(root, { recursive: true, force: true }); }
});

test("native result capture is limited to enrolled CI commands and reports only their closed result", async () => {
  const root = await mkdtemp(join(tmpdir(), "effect-ci-native-result-")), boot = join(root, "boot");
  await writeFile(boot, "fixture-boot");
  const reports: unknown[] = [], originalInfo = console.info;
  console.info = (label, event) => { reports.push({ label, event }); };
  try {
    for (const mode of ["native", "foreign-action", "showcase"] as const) {
      const calls: string[][] = [], stored = new Map<string, unknown>();
      const host = new NativeWorkspaceContainer({ container: { running: true,
        async exec(input: string[]) {
          const argv = [...input]; calls.push([...argv]);
          const capture = argv.length > 6 && argv[5] === "/proc/sys/kernel/random/boot_id";
          if (argv[5] === "/proc/sys/kernel/random/boot_id") argv[5] = boot;
          // Only the platform process backend is simulated: execute a fixed
          // shell fixture instead of pnpm, never the actual project command.
          if (capture) argv.splice(6, argv.length - 6, "sh", "-c", "printf fixture-output; exit 7");
          const output = mode !== "native" ? { exitCode: 7, stdout: Buffer.from("fixture-output"), stderr: Buffer.alloc(0) }
            : await new Promise<any>((resolve, reject) => {
              const child = spawn(argv[0]!, argv.slice(1), { stdio: ["ignore", "pipe", "pipe"] });
              const stdout: Buffer[] = [], stderr: Buffer[] = [];
              child.stdout.on("data", bytes => stdout.push(bytes)); child.stderr.on("data", bytes => stderr.push(bytes));
              child.on("error", reject); child.on("close", exitCode => resolve({ exitCode, stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr) }));
            });
          return { output: async () => output };
        },
      }, blockConcurrencyWhile: (operation: () => Promise<unknown>) => operation(), storage: { list: async () => new Map(), get: async (key: string) => stored.get(key), put: async (key: string, value: unknown) => { stored.set(key, value); } } }, {});
      assert.deepEqual(await host.execute("pnpm check", "/workspace/repository", mode === "foreign-action" ? "foreign" : "check",
        undefined, [], "/workspace/repository", { image: mode === "showcase" ? "showcase" : "ci", loginShell: false }),
      { exitCode: 7, stdout: "fixture-output", stderr: "" });
      assert.equal(calls.some(argv => argv[5] === "/proc/sys/kernel/random/boot_id"), mode === "native");
      if (mode === "showcase") assert.equal(calls[0]?.[0], "/usr/bin/setpriv", "showcase restrictions remain in front of its direct command");
    }
    assert.deepEqual(reports, [{ label: "[native-command-result]", event: { operation: "check", exitCode: 7, recovered: false } }]);
  } finally { console.info = originalInfo; await rm(root, { recursive: true, force: true }); }
});

test("the actual workspace executor returns a recorded nonzero result after transport loss without replay or restoring an ancestor", async () => {
  const root = await mkdtemp(join(tmpdir(), "effect-ci-captured-workspace-"));
  const boot = join(root, "boot"), effects = join(root, "effects");
  await writeFile(boot, "fixture-boot");
  const stored = new Map<string, unknown>(), boundaries: any[] = [];
  let commands = 0, starts = 0;
  class CapturedWorkspace extends WorkspaceContainer {
    constructor(ctx: any, environment: any) { super(ctx, environment); }
    captureExecutionResult() { return true; }
    capturedExecutionResult(event: any) { boundaries.push(event); throw Error("A failed result logger cannot change execution"); }
  }
  const container = { running: true,
    start() { starts++; throw Error("Never restore an ancestor for result recovery"); },
    async exec(input: string[], options: { cwd?: string } = {}) {
      const argv = [...input];
      const business = argv.length > 6 && argv[5] === "/proc/sys/kernel/random/boot_id";
      if (argv[5] === "/proc/sys/kernel/random/boot_id") argv[5] = boot;
      if (business) commands++;
      const output = await new Promise<any>((resolve, reject) => {
        const child = spawn(argv[0]!, argv.slice(1), { cwd: options.cwd, stdio: ["ignore", "pipe", "pipe"] });
        const stdout: Buffer[] = [], stderr: Buffer[] = [];
        child.stdout.on("data", bytes => stdout.push(bytes)); child.stderr.on("data", bytes => stderr.push(bytes));
        child.on("error", reject);
        child.on("close", exitCode => resolve({ exitCode, stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr) }));
      });
      return { output: async () => { if (business) throw Error("lost provider exec channels"); return output; } };
    },
  };
  const workspace = new CapturedWorkspace({ container, blockConcurrencyWhile: (operation: () => Promise<unknown>) => operation(), storage: { list: async () => new Map(),
    get: async (key: string) => stored.get(key), put: async (key: string, value: unknown) => { stored.set(key, value); },
  } }, {});
  try {
    const result = await workspace.execute('printf x >> effects; printf original; printf failure >&2; exit 7', root, "test",
      undefined, [], root, { loginShell: false });
    assert.deepEqual(result, { exitCode: 7, stdout: "original", stderr: "failure" });
    assert.equal(await readFile(effects, "utf8"), "x");
    assert.equal(commands, 1); assert.equal(starts, 0);
    assert.deepEqual(boundaries, [{ exitCode: 7, recovered: true }]);
    await assert.rejects(workspace.execute("must not run", root, "another-action"), /another action/);
    assert.equal(commands, 1);
    assert.ok(stored.has("workingMutation"), "recovered result does not pretend that workspace publication already happened");
  } finally { await rm(root, { recursive: true, force: true }); }
});

function fixture() {
  const stored = new Map<string, any>([["activeCheckpoint", revision]]);
  const snapshots = new Map<string, string[]>([["checkout", ["package.json"]]]);
  let files = ["package.json"], captures = 0, starts = 0, commands = 0;
  let failSnapshot: "none" | "running" | "stopped" = "none", failRelease = false, failStorageAck = false;
  let queryResponse: string | undefined;
  let outputResponse: string | undefined;
  let failCommandOutput = false;
  let failReadiness = false;
  const container = {
    running: true, images: {},
    start(options: any) { starts++; const saved = snapshots.get(options.containerSnapshot.id); if (!saved) throw Error("Ancestor snapshot unavailable"); files = [...saved]; this.running = true; },
    async destroy() { this.running = false; if (failRelease) { failRelease = false; throw Error("Lost release acknowledgement"); } },
    async snapshotContainer({ name }: any) {
      captures++;
      if (failSnapshot !== "none") {
        if (failSnapshot === "stopped") this.running = false;
        failSnapshot = "none";
        throw Error("The container snapshot could not be completed due to an internal error");
      }
      const snapshot = { id: "snapshot-" + captures, name, size: files.length };
      snapshots.set(snapshot.id, [...files]); return snapshot;
    },
    async exec(command: string[]) {
      let exitCode = 0, stdout = new Uint8Array();
      if (failReadiness && command.at(-1) === "fixed-ready") exitCode = 1;
      if (command[0] === "/usr/bin/python3" && outputResponse !== undefined) {
        const input = command.at(-1);
        const listing = input?.startsWith("{") && JSON.parse(input).paths === null;
        stdout = new TextEncoder().encode(listing
          ? JSON.stringify(JSON.parse(outputResponse).files?.map((file: { path: string }) => file.path) ?? [])
          : outputResponse);
      }
      else if ((command[0] === "sh" || command[0] === "/bin/sh") && command.at(-1)?.includes("git --no-pager diff") && queryResponse !== undefined) {
        stdout = new TextEncoder().encode(queryResponse);
      }
      else if (command[0] === "sh") { commands++; files.push("node_modules/.bin/vpr"); }
      else if (command[0] === "test") exitCode = command.at(-1) === "." || files.includes(command.at(-1)!) ? 0 : 1;
      else if (command[0] === "cat") stdout = new TextEncoder().encode(files.at(-1)!);
      return { exitCode: Promise.resolve(exitCode), output: async () => {
        if (failCommandOutput && command[0] === "sh") throw Error("private-provider-cause-not-for-logs");
        return { exitCode, stdout, stderr: new Uint8Array() };
      } };
    },
  };
  const ctx = { container, blockConcurrencyWhile: (operation: () => Promise<unknown>) => operation(), storage: { list: async () => new Map(),
    get: async (key: string) => stored.get(key),
    delete: async (key: string) => stored.delete(key),
    put: async (key: string | Record<string, any>, value: any) => {
      if (typeof key === "string") stored.set(key, structuredClone(value));
      else {
        for (const [k, v] of Object.entries(key)) stored.set(k, structuredClone(v));
        if (failStorageAck && key["committed:install-workspace"]) { failStorageAck = false; throw Error("Lost storage acknowledgement"); }
      }
    },
  } };
  let workspace = new WorkspaceContainer(ctx, {});
  const commit = (release = false) => workspace.checkpoint("install-workspace", release,
    { cwd: "/workspace/repository", stepId: "install", revision });
  return {
    install: () => workspace.execute("npm ci", "/workspace/repository", "install", revision),
    installWithReadiness: () => workspace.execute("npm ci", "/workspace/repository", "install", revision, [], "/workspace/repository",
      { readyCommand: "fixed-ready", loginShell: false }),
    commit, restart: () => { workspace = new WorkspaceContainer(ctx, {}); },
    failCommandOutput: () => { failCommandOutput = true; },
    failReadiness: () => { failReadiness = true; },
    fail: (mode: typeof failSnapshot) => { failSnapshot = mode; },
    releaseFailure: () => { failRelease = true; },
    storageFailure: () => { failStorageAck = true; },
    stop: () => { container.running = false; },
    counts: () => ({ captures, starts, commands }),
    contents: (snapshot: any) => snapshots.get(snapshot.id),
    foreignStep: () => workspace.exists(".", "/workspace/repository", "other", revision),
    foreignRevision: () => workspace.exists(".", "/workspace/repository", "install", { ...revision, id: "foreign" }),
    importSource: () => workspace.materializeSource([{ path: "health.js", base64: "MjAw" }]),
    dropAncestor: () => snapshots.delete("checkout"),
    foreignCommit: () => workspace.checkpoint("install-workspace", false,
      { cwd: "/workspace/repository", stepId: "install", revision: { ...revision, id: "foreign" } }),
    addInput: (id: string, text: string) => snapshots.set(id, ["output.txt", text]),
    readInput: (id: string, stepId = "bundle") => workspace.readFile("output.txt", "/workspace/repository", stepId, { id, name: id, size: 2 }),
    sourceQuery: (value: string) => { queryResponse = value; },
    provider: () => workspace,
    outputManifest: (value: unknown) => { outputResponse = JSON.stringify(value); },
    inspect: (id = "checkout") => workspace.inspectOutput({ id, size: 1 }, "/workspace/repository", ["dist/**"]),
    running: () => container.running,
    workspace: () => workspace,
  };
}

test("serial actions continue in the live workspace; snapshots are restored only for a fork or lost container", async () => {
  const f = fixture(), cwd = "/workspace/repository";
  // Checkout then install in one workspace, as a run's primary container does.
  await f.workspace().execute("git checkout", cwd, "checkout");
  const checkout = await f.workspace().checkpoint("checkout-workspace", false, { cwd, stepId: "checkout" });
  const starts = f.counts().starts;
  assert.equal(await f.workspace().claimLineage("install", checkout.id), true, "the next serial action continues here");
  assert.equal(await f.workspace().claimLineage("lint", checkout.id), false, "a parallel consumer of the same revision forks");
  await f.workspace().execute("npm ci", cwd, "install", checkout);
  const installed = await f.workspace().checkpoint("install-workspace", false, { cwd, stepId: "install", revision: checkout });
  assert.equal(f.counts().starts, starts, "no snapshot restore between serial actions");
  assert.equal(await f.workspace().claimLineage("lint", checkout.id), false, "an older revision is not this workspace any more");
  assert.equal(await f.workspace().claimLineage("build", installed.id), true);
  f.restart();
  assert.equal(await f.workspace().claimLineage("build", installed.id), true, "the claim survives replay");
  assert.equal(await f.workspace().claimLineage("test", installed.id), false);
  // A lost container is recovered from the durability snapshot, never by rerunning commands.
  f.stop();
  await f.workspace().execute("vp build", cwd, "build", installed);
  assert.equal(f.counts().starts, starts + 1, "only a lost container restores its snapshot");
});

test("a live commit snapshots nothing; a fork or output read snapshots it once; a lost one fails instead of restoring an ancestor", async () => {
  const f = fixture(), cwd = "/workspace/repository";
  await f.workspace().execute("git checkout", cwd, "checkout");
  const checkout = await f.workspace().commitLive("checkout-workspace", { cwd, stepId: "checkout" });
  assert.match(checkout.id, /^live:/);
  assert.equal(await f.workspace().commitLive("checkout-workspace", { cwd, stepId: "checkout" }).then((value: any) => value.id), checkout.id,
    "a replayed commit returns the same revision");
  assert.equal(await f.workspace().claimLineage("install", checkout.id), true, "the next serial action continues here");
  await f.workspace().execute("npm ci", cwd, "install", checkout);
  await assert.rejects(f.workspace().realizeLive(checkout.id), /never snapshotted/, "a superseded live revision cannot be forked");
  const installed = await f.workspace().commitLive("install-workspace", { cwd, stepId: "install", revision: checkout });
  assert.equal(f.counts().captures, 0, "serial actions take no snapshots");
  const forked = await f.workspace().realizeLive(installed.id);
  assert.equal((await f.workspace().realizeLive(installed.id)).id, forked.id, "a fork snapshots a live revision once");
  assert.equal(f.counts().captures, 1);
  assert.equal(await f.workspace().claimLineage("build", installed.id), true, "the primary still continues the lineage");
  await f.workspace().execute("vp build", cwd, "build", installed);
  const built = await f.workspace().commitLive("build-workspace", { cwd, stepId: "build", revision: installed });
  f.stop();
  await assert.rejects(f.workspace().execute("vp test", cwd, "test", built), /never snapshotted/,
    "a lost live workspace fails; it never restores the older realized snapshot");
});

test("an unavailable direct exec result remains unknown and never re-executes the command", async () => {
  const f = fixture();
  f.failCommandOutput();
  await assert.rejects(f.install(), /private-provider-cause-not-for-logs/);
  assert.equal(f.counts().commands, 1, "observing a lost output never re-executes the command");
});

test("a failed restored-container readiness probe is not reported as a started business command", async () => {
  const f = fixture(); f.failReadiness();
  await assert.rejects(f.installWithReadiness(), /Container readiness check failed/);
  assert.equal(f.counts().commands, 0);
});

test("snapshot output reads stop their inspection VM without creating a business checkpoint", async () => {
  const f = fixture();
  const manifest = { version: 1, patterns: ["dist/**"], files: [{ path: "dist/index.html", size: 3, sha256: "a".repeat(64), executable: false }] };
  f.outputManifest(manifest);
  assert.deepEqual(await f.inspect(), manifest);
  assert.equal(f.running(), false);
  assert.deepEqual(f.counts(), { starts: 1, commands: 0, captures: 0 });
  f.outputManifest({ invalid: true });
  await assert.rejects(f.inspect());
  assert.equal(f.running(), false, "Even an invalid manifest releases its inspection VM");
});

test("snapshot output inspection cannot replace or stop uncheckpointed business work", async () => {
  const f = fixture(); await f.install(); const before = f.counts();
  await assert.rejects(f.inspect(), /uncheckpointed/);
  assert.equal(f.running(), true);
  assert.deepEqual(f.counts(), before);
  assert.ok(f.contents(await f.commit())?.includes("node_modules/.bin/vpr"));
});

test("a native source comparison cannot claim mutation ownership and block the selected action", async () => {
  const f = fixture(), head = "a".repeat(40), base = "b".repeat(40);
  const commands: string[] = [];
  let failure: string | undefined;
  const execute = f.provider().execute.bind(f.provider());
  f.provider().execute = async (...args: any[]) => {
    commands.push(args[0]);
    try { return await execute(...args); }
    catch (error) { failure = (error as Error).message; throw error; }
  };
  f.sourceQuery(`${base}\0${head}\0apps/site/index.html\0`);
  const receipts = new Map<string, unknown>();
  const runner = makeRunner({ binding: { getByName: () => f.provider() },
    repository: "https://github.com/example/public", revision: head, workspaceId: "source-query",
    step: { do: async (name: string, ...args: any[]) => {
      if (!receipts.has(name)) receipts.set(name, await args.at(-1)());
      return receipts.get(name);
    } },
  });
  const build = step("build", function* () {
    const source = yield* Source;
    return yield* (yield* source.checkout()).exec("npm run build");
  });
  const program = workflow("source-selection", function* () {
    const source = yield* Source;
    assert.deepEqual(yield* source.changes(), { status: "known", base, head, paths: ["apps/site/index.html"] });
    assert.equal(yield* source.changed("apps/site/**"), true);
    assert.equal(yield* source.changed("unrelated/**"), false);
    return yield* build;
  });
  try {
    await runWorkflow(program, { output: "silent", source: runner.source, executor: runner.executor,
      workspacePersistence: runner.persistence, event: { _tag: "Push", raw: { provider: "github" }, sha: head, comparison: { base, head } } });
  } catch (error) { throw Error(failure ?? (error as Error).message); }
  assert.deepEqual(commands, ["npm run build"], "The source read must not use the mutation command adapter");
  assert.equal(f.counts().captures, 1, "Only completed build output is published, not query reads");
});

test("a source query cannot discard another action's uncheckpointed native output", async () => {
  const f = fixture(), head = "a".repeat(40), base = "b".repeat(40);
  await f.install();
  const before = f.counts();
  const runner = makeRunner({ binding: { getByName: () => f.provider() },
    repository: "https://github.com/example/public", revision: head, workspaceId: "dirty-source",
    // Checkout has already completed in the native journal. It must not run
    // again just because this subsequent read cannot inspect a dirty container.
    step: { do: async (name: string, ...args: any[]) => name === "checkout" ? undefined : args.at(-1)() },
  });
  const program = workflow("dirty-source", function* () { return yield* (yield* Source).changes(); });
  const result = await runWorkflow(program, { output: "silent", source: runner.source, executor: runner.executor,
    event: { _tag: "Push", raw: { provider: "github" }, sha: head, comparison: { base, head } } });
  assert.deepEqual(result.value, { status: "unknown", reason: "unavailable" });
  assert.deepEqual(f.counts(), before, "A failed read cannot restart, command or capture the dirty workspace");
  assert.ok(f.contents(await f.commit())?.includes("node_modules/.bin/vpr"));
});

test("one action reads each immutable dependency revision, even when both contain the same path", async () => {
  const f = fixture(); f.addInput("left", "LEFT"); f.addInput("right", "RIGHT");
  assert.equal(await f.readInput("left"), "LEFT");
  assert.equal(await f.readInput("right"), "RIGHT");
  assert.equal(await f.readInput("left"), "LEFT");
  const before = f.counts();
  assert.equal(await f.readInput("left"), "LEFT");
  assert.deepEqual(f.counts(), before, "An unchanged clean input does not restart its container");
  assert.equal(before.starts, 3, "Only actual revision changes materialize another input");
});

test("different actions already read distinct snapshots with the same file path", async () => {
  const f = fixture(); f.addInput("left", "LEFT"); f.addInput("right", "RIGHT");
  assert.equal(await f.readInput("left", "first"), "LEFT");
  assert.equal(await f.readInput("right", "second"), "RIGHT");
  assert.equal(await f.readInput("left", "first"), "LEFT");
});

test("switching a same-action read cannot discard uncheckpointed command output", async () => {
  const f = fixture(); f.addInput("right", "RIGHT"); await f.install();
  const before = f.counts();
  await assert.rejects(f.readInput("right", "install"), /uncheckpointed/i);
  assert.deepEqual(f.counts(), before);
  assert.ok(f.contents(await f.commit())?.includes("node_modules/.bin/vpr"));
});

test("granular file checkpoints distinguish input, path and repeated observations without rewriting replay", async () => {
  const receipts = new Map<string, unknown>(), calls: string[] = [];
  let version = 1;
  const provider = {
    async readFile(path: string, cwd: string, _step: string, revision: { id: string }) {
      calls.push(`read:${revision.id}:${path}`); return `${revision.id}:${cwd}:${path}:${version}`;
    },
    async exists(_path: string, _cwd: string, _step: string, revision: { id: string }) { calls.push(`exists:${revision.id}`); return revision.id === "left"; },
  };
  const step = { do: async (name: string, ...args: any[]) => {
    if (!receipts.has(name)) receipts.set(name, structuredClone(await args.at(-1)({ attempt: 1 })));
    return structuredClone(receipts.get(name));
  } };
  const runner = () => makeRunner({ binding: { getByName: () => provider }, repository: "https://github.com/example/public", revision: "a".repeat(40), workspaceId: "files", step });
  const input = (id: string) => Workspace.remote("files", "/workspace", { provider: "cloudflare-container", value: { id, name: id, size: 1 } });
  const read = (r: any, id: string, path = "output.txt") => runPromise(r.fileSystem.readFile(input(id), path, "bundle"));
  const first = runner();
  assert.equal(await read(first, "left"), "left:/workspace:output.txt:1");
  assert.equal(await read(first, "right"), "right:/workspace:output.txt:1");
  assert.equal(await read(first, "left", "a/b"), "left:/workspace:a/b:1");
  assert.equal(await read(first, "left", "a-b"), "left:/workspace:a-b:1");
  version = 2;
  assert.equal(await read(first, "left"), "left:/workspace:output.txt:2");
  assert.equal(await runPromise(first.fileSystem.exists(input("left"), "output.txt", "bundle")), true);
  assert.equal(await runPromise(first.fileSystem.exists(input("right"), "output.txt", "bundle")), false);
  const before = calls.length, retained = JSON.stringify([...receipts]);
  version = 3;
  const replay = runner();
  assert.equal(await read(replay, "left"), "left:/workspace:output.txt:1");
  assert.equal(await read(replay, "right"), "right:/workspace:output.txt:1");
  assert.equal(await read(replay, "left", "a/b"), "left:/workspace:a/b:1");
  assert.equal(await read(replay, "left", "a-b"), "left:/workspace:a-b:1");
  assert.equal(await read(replay, "left"), "left:/workspace:output.txt:2");
  assert.equal(await runPromise(replay.fileSystem.exists(input("left"), "output.txt", "bundle")), true);
  assert.equal(await runPromise(replay.fileSystem.exists(input("right"), "output.txt", "bundle")), false);
  assert.equal(calls.length, before, "Replay uses each original observation, not one cached path for the whole action");
  assert.equal(JSON.stringify([...receipts]), retained);
});

test("cached whole-action bodies do not shift subsequent granular file ordinals on replay", async () => {
  const receipts = new Map<string, unknown>(); let reads = 0;
  const provider = { async readFile(_path: string, _cwd: string, _step: string, revision: { id: string }) { reads++; return revision.id; } };
  const step = { do: async (name: string, ...args: any[]) => {
    if (!receipts.has(name)) receipts.set(name, structuredClone(await args.at(-1)({ attempt: 1 })));
    return structuredClone(receipts.get(name));
  } };
  const input = (id: string) => Workspace.remote("files", "/workspace", { provider: "cloudflare-container", value: { id, name: id, size: 1 } });
  const execute = async () => {
    const runner = makeRunner({ binding: { getByName: () => provider }, repository: "https://github.com/example/public", revision: "a".repeat(40), workspaceId: "files", step });
    const body = await runPromise(runner.actionExecutor.execute({ stepId: "bundle", options: {}, run: () => gen(function* () {
      const value = yield* runner.fileSystem.readFile(input("left"), "output.txt", "bundle");
      return { value, commands: [], events: [] };
    }) }));
    assert.equal(body.value, "left");
    assert.equal(await runPromise(runner.fileSystem.readFile(input("right"), "output.txt", "bundle")), "right");
  };
  await execute(); assert.equal(reads, 2);
  await execute(); assert.equal(reads, 2, "Both native checkpoints replay without new RPCs");
});

test("a snapshot retry keeps the same still-running install, including after provider-object restart", async () => {
  for (const restart of [false, true]) {
    const f = fixture(); await f.install(); f.fail("running");
    await assert.rejects(f.commit(), /snapshot could not/);
    if (restart) f.restart();
    const saved = await f.commit();
    assert.ok(f.contents(saved)?.includes("node_modules/.bin/vpr"), "retry must capture installed files, not the checkout ancestor");
    assert.equal(f.counts().commands, 1, "snapshot recovery never reruns installation");
  }
});

test("a failed snapshot followed by container loss cannot acknowledge an ancestor as a successful install", async () => {
  for (const restart of [false, true]) {
    const f = fixture(); await f.install(); const starts = f.counts().starts; f.fail("stopped");
    await assert.rejects(f.commit(), /snapshot could not/);
    if (restart) f.restart();
    await assert.rejects(f.commit(), /uncheckpointed|uncommitted/i);
    assert.equal(f.counts().captures, 1);
    assert.equal(f.counts().starts, starts, "lost mutations cannot be replaced with an ancestor");
    assert.equal(f.counts().commands, 1);
  }
});

test("a committed install survives a lost release acknowledgement without recapturing the ancestor", async () => {
  const f = fixture(); await f.install(); f.releaseFailure();
  await assert.rejects(f.commit(true), /release acknowledgement/);
  f.restart(); f.dropAncestor(); const saved = await f.commit(true);
  assert.ok(f.contents(saved)?.includes("node_modules/.bin/vpr"));
  assert.equal(f.counts().captures, 1, "return the existing immutable commit after acknowledgement loss");
  assert.equal(f.counts().commands, 1);
});

test("uncommitted action state cannot be replaced by another step after object restart", async () => {
  const f = fixture(); await f.install(); const starts = f.counts().starts; f.restart();
  await assert.rejects(f.foreignStep(), /uncheckpointed|uncommitted/i);
  assert.equal(f.counts().starts, starts);
  await assert.rejects(f.foreignRevision(), /uncheckpointed|uncommitted/i);
  assert.equal(f.counts().starts, starts);
});

test("a saved snapshot survives a lost storage acknowledgement, not just a lost release acknowledgement", async () => {
  const f = fixture(); await f.install(); f.storageFailure();
  await assert.rejects(f.commit(), /storage acknowledgement/);
  f.restart(); f.dropAncestor(); const saved = await f.commit();
  assert.ok(f.contents(saved)?.includes("node_modules/.bin/vpr"));
  assert.equal(f.counts().captures, 1);
  assert.equal(f.counts().commands, 1);
  await assert.rejects(f.foreignCommit(), /another action or input revision/);
});

test("source materialization also records uncheckpointed changes before a container can disappear", async () => {
  const f = fixture(); await f.importSource(); const starts = f.counts().starts;
  f.stop(); f.restart();
  await assert.rejects(f.foreignStep(), /uncheckpointed/i);
  assert.equal(f.counts().starts, starts);
});

// Only the native step journal and container are simulated here. These tests
// exercise the real command adapter plus the real WorkspaceContainer guard;
// they are not hosted native Workflow or real container-loss evidence.
function commandJournal() {
  const receipts = new Map<string, unknown>(), names: string[] = [];
  const step = { do: async (name: string, ...args: any[]) => {
    names.push(name);
    if (!receipts.has(name)) receipts.set(name, structuredClone(await args.at(-1)()));
    return structuredClone(receipts.get(name));
  } };
  const replay = () => {
    const execute = makeCommandStepExecutor(step as any);
    return (body: () => Promise<any>) => execute({
      stepId: "install", command: "npm ci", options: {},
      workspace: { cwd: "/workspace/repository" } as any,
    }, body);
  };
  return { replay, receipts, names };
}

test("replayed granular command receipts cannot publish a filesystem lost before its checkpoint", async () => {
  const f = fixture(), journal = commandJournal();
  const execute = journal.replay();
  await execute(f.install);
  await execute(f.install);
  const saved = JSON.stringify([...journal.receipts]), before = f.counts();
  f.stop(); f.restart();
  const replay = journal.replay();
  // The durable results still exist, but neither result contains the files.
  await replay(() => { throw Error("Never replay an external command merely to recover its output files"); });
  await replay(() => { throw Error("Never replay an external command merely to recover its output files"); });
  await assert.rejects(f.commit(), /uncheckpointed|uncommitted/i);
  assert.deepEqual(f.counts(), before, "No command replay, ancestor restart or snapshot acknowledgement");
  assert.equal(JSON.stringify([...journal.receipts]), saved, "Receipt history is not rewritten by failed publication");
  assert.deepEqual(journal.names, ['command:["install",1]', 'command:["install",2]', 'command:["install",1]', 'command:["install",2]']);
});

test("granular receipt replay preserves a separately published workspace after object restart", async () => {
  const f = fixture(), journal = commandJournal();
  const execute = journal.replay();
  await execute(f.install);
  await execute(f.install);
  const published = await f.commit(), before = f.counts();
  f.stop(); f.restart(); f.dropAncestor();
  const replay = journal.replay();
  await replay(() => { throw Error("The command already completed"); });
  await replay(() => { throw Error("The command already completed"); });
  assert.deepEqual(await f.commit(), published, "Return the immutable publication, not an ancestor or a new capture");
  assert.ok(f.contents(published)?.includes("node_modules/.bin/vpr"));
  assert.deepEqual(f.counts(), before);
  assert.equal(journal.receipts.size, 2);
});
