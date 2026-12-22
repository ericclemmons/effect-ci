// A deploy never starts while an earlier one may still be shipping: not when its run can't be asked,
// and not when its run was stopped but its command goes on.
import assert from "node:assert/strict";
import test from "node:test";
import * as Supersede from "@effect-ci/ci/supersede";
import { BranchState, runSuperseded, supersededExitCode, type BranchEvent, type SupersedeRun } from "../../../packages/cloudflare/src/branch-supersede.ts";
import { runEnded } from "./artifacts-push.ts";

const root = "/workspace/repository";
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const memory = () => {
  const values = new Map<string, unknown>();
  return {
    get: async (key: string) => values.get(key),
    put: async (key: string | Record<string, unknown>, value?: unknown) => {
      for (const [name, entry] of typeof key === "string" ? [[key, value] as const] : Object.entries(key)) values.set(name, structuredClone(entry));
    },
    delete: async (keys: string | ReadonlyArray<string>) => { for (const name of typeof keys === "string" ? [keys] : keys) values.delete(name); },
    list: async ({ prefix }: { prefix: string }) => new Map([...values].filter(([name]) => name.startsWith(prefix))),
  } as unknown as ConstructorParameters<typeof BranchState>[0];
};

/** Main with commits c1, c2, …, each with a Container per run. `status` is what the platform says of a
 * run that something else asks about: each deploy's own question, as it starts, gets "running". */
const host = (status: (run: string) => string, stop: (run: string) => boolean = () => true) => {
  const listeners = new Set<(event: BranchEvent) => void>(), containers = new Map<string, () => void>(), events: string[] = [];
  class State extends BranchState {
    override async update(id: string, patch: Parameters<BranchState["update"]>[1]) {
      await super.update(id, patch);
      const attempt = patch.state && patch.state !== "running" ? await this.attempt(id) : undefined;
      if (attempt) for (const listener of [...listeners]) listener({ attempt });
    }
    async watch() {}
    async unwatch() {}
  }
  const main = new State(memory(), async container => {
    if (!stop(container)) throw Error("Its Container still runs");
    containers.get(container)?.();
  });
  let live = "", landed: string[] = [];
  const started = new Set<string>(), stopped = new Set<string>();
  const workflow = { get: async (run: string) => {
    const said = stopped.has(run) ? "terminated" : started.has(run) ? status(run) : "running";
    if (said.startsWith("throws ")) throw Error(said.slice(7));
    return { status: async () => ({ status: said }) };
  } } as never;
  const options: SupersedeRun = {
    coordinator: main, branch: "main", protected: true, environment: "image", landed: async () => landed,
    alive: async run => !await runEnded(workflow, run),
    changes: async (from, to) => Supersede.changesOf(from, to, from === to ? [] : [["M", "app.txt"]]),
    subscribe: async listener => { listeners.add(listener); return async () => { listeners.delete(listener); }; },
  };
  const deploy = async (run: string, commit: string, takes: number, result: "sent" | "lost" = "sent") => {
    if (!landed.includes(commit)) { landed = [commit, ...landed]; await main.push(commit); }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const interrupt = () => { if (timer) { clearTimeout(timer); timer = undefined; events.push(`${run} stopped`); } };
    containers.set(run, interrupt);
    const { exitCode } = await runSuperseded(options, { stepId: "deploy", command: "deploy", root, cwd: root, run, commit, container: run, variables: { TOKEN: { secret: true, seen: "x" } },
      interrupt: async () => interrupt(),
      execute: () => new Promise((resolve, reject) => {
        started.add(run);
        events.push(`${run} starts`);
        timer = setTimeout(() => { timer = undefined; live = commit; events.push(`${run} ends`); resolve({ exitCode: 0, stdout: "", stderr: "" }); }, takes);
        if (result === "lost") setTimeout(() => reject(Error("Network connection lost.")), takes / 4);
      }),
      readFile: async (path: string) => path.endsWith(".reads") ? undefined : JSON.stringify({ exitCode: 0, incomplete: null, followed: true, reads: [`${root}/app.txt`], readDirs: [], writes: [] }) });
    return exitCode;
  };
  return { main, deploy, events, live: () => live, stop: (run: string) => stopped.add(run) };
};

for (const said of ["throws Network connection lost.", "throws Durable Object reset because its code was updated.", "unknown"])
  test(`a run nobody can ask about counts as running: ${said}`, async () => {
    const { deploy, events, live, main } = host(run => run === "A" ? said : "running");
    const older = deploy("A", "c1", 200);
    await pause(20);
    assert.equal(await deploy("B", "c2", 10), 0);
    assert.equal(await older, 0);
    assert.deepEqual(events, ["A starts", "A ends", "B starts", "B ends"]);
    assert.equal(live(), "c2");
    assert.ok((await main.timeline()).some(line => line.includes("can't tell whether run A still goes")));
  });

for (const said of ["terminated", "throws (instance.not_found) Instance does not exist"])
  test(`a run stopped during its deploy: its command is stopped first, then the next one ships: ${said}`, async () => {
    const { deploy, events, live } = host(run => run === "A" ? said : "running");
    void deploy("A", "c1", 200);
    await pause(20);
    assert.equal(await deploy("B", "c2", 10), 0);
    await pause(250);
    assert.deepEqual(events, ["A starts", "A stopped", "B starts", "B ends"]);
    assert.equal(live(), "c2");
  });

test("its command can't be confirmed stopped: the next deploy waits for the command's own end", async () => {
  const { deploy, events, live, main } = host(run => run === "A" ? "terminated" : "running", () => false);
  const older = deploy("A", "c1", 200);
  await pause(20);
  assert.equal(await deploy("B", "c2", 10), 0);
  await older;
  assert.deepEqual(events, ["A starts", "A ends", "B starts", "B ends"]);
  assert.equal(live(), "c2");
  assert.ok((await main.timeline()).some(line => line.includes("its command may still run: waiting until its Container is gone")));
});

test("no answer the first time: it is asked again, and then the next deploy goes on", async () => {
  let asked = 0;
  const { deploy, events } = host(run => run !== "A" ? "running" : asked++ ? "terminated" : "throws Network connection lost.");
  void deploy("A", "c1", 60_000);
  await pause(20);
  assert.equal(await deploy("B", "c2", 10), 0);
  assert.equal(asked, 2);
  assert.deepEqual(events, ["A starts", "A stopped", "B starts", "B ends"]);
});

test("a run stopped while it waited for its turn never ships", async () => {
  const { deploy, events, live, stop } = host(() => "running");
  const older = deploy("A", "c1", 100);
  await pause(20);
  const waiting = deploy("B", "c2", 10);
  await pause(20);
  stop("B");
  assert.equal(await waiting, supersededExitCode);
  await older;
  assert.deepEqual(events, ["A starts", "A ends"]);
  assert.equal(live(), "c1");
});

test("a deploy whose result was lost is stopped before the next one ships", async () => {
  const { deploy, events } = host(() => "running");
  const older = assert.rejects(deploy("A", "c1", 200, "lost"));
  await pause(20);
  assert.equal(await deploy("B", "c2", 10), 0);
  await older;
  await pause(250);
  assert.deepEqual(events, ["A starts", "A stopped", "B starts", "B ends"]);
});
