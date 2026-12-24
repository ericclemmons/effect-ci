// `ci ssh` on the host: the real run, from the plan to the open machine. Only the platform is simulated.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import * as CI from "@effect-ci/ci";
import * as Effect from "effect/Effect";
import { checkEndLines } from "./git-endpoint.ts";
import { RunSteps } from "./run-steps.ts";
import { sshCommand, waitForSsh, writeSshShell } from "./ssh.ts";
import { standaloneProgram } from "./standalone-program.ts";
import { image, run, worker, type Platform } from "./standalone-run.test-support.ts";

interface Node { readonly id: string; readonly secrets?: ReadonlyArray<string>; readonly after?: ReadonlyArray<string>; readonly asks?: true; readonly container?: CI.ContainerSize }
const plan = (...nodes: ReadonlyArray<Node>) => () => JSON.stringify({ plan: { plan: {
  nodes: nodes.map(({ id, secrets = [], asks, container }) => ({ id, target: id, dependencies: [], after: [], secrets, ...(container ? { container } : {}), ...(asks ? { approvals: [{ key: "ab".repeat(8) }] } : {}) })),
  next: { asked: nodes.map(({ id }) => id), passes: true, checks: nodes.map(({ id, after = [] }) => ({ id, after, runs: [id] })) } } } });
const build = plan({ id: "build", after: ["lint"] }, { id: "lint" });
const queued = { ref: `refs/effect-ci/queue/main/${"a".repeat(40)}` };

/** A `ci ssh` run whose check ends with `exitCode`. */
const look = async (ssh: object, { exitCode = 1, stderr = "src/index.ts:4:7 error TS2322", payload = {}, ...platform }: Platform & { readonly exitCode?: number; readonly stderr?: string; readonly payload?: object } = {}) => {
  const commands: string[] = [], environments: Record<string, string>[] = [], stored: string[] = [];
  const store = new Proxy({}, { get: (_, method: string) => method === "then" ? undefined : async () => { stored.push(method); return method === "acquire" || method === "landed" ? true : undefined; } });
  const ran = await run({ ref: "refs/heads/feature", ssh, ...payload }, { plan: build, store, ...platform,
    onLaunch: async (launch, supersede) => {
      assert.equal(supersede, undefined, "no branch's record knows of it");
      if (launch.stepId === "project workflow") return undefined;
      commands.push(launch.command);
      return launch.command.startsWith("# effect-ci run ") ? { exitCode, stdout: "", stderr } : undefined;
    },
    onContainer: (name, method, args) => { platform.onContainer?.(name, method, args); if (method === "launchCheck" && (args[0] as { stepId: string }).stepId !== "project workflow") environments.push(args[4] as Record<string, string>); } });
  return { ...ran, commands, environments, stored };
};

test("a check that fails again: its machine opens, cut off from the host, and stops once nobody is in it", async () => {
  const order: string[] = [];
  const { said, ends, failure, commands, released, started } = await look({ check: "build" }, { environment: { EFFECT_CI_DEPLOY_ACCOUNT_ID: "the-account" }, onContainer: (name, method) => { if (name === "run-1:step=build") order.push(method); } });
  assert.deepEqual(said, [{ is: "open", container: "id of run-1:step=build", account: "the-account", shell: "/tmp/ci-shell", unset: [] }, { is: "closed" }]);
  assert.equal(commands.length, 3, "the check, the shell's script, and the wait");
  assert.match(commands[0]!, /^# effect-ci run build\n/);
  assert.match(commands[2]!, /while sleep 1/);
  assert.deepEqual(order.filter(method => ["launchCheck", "openForSsh", "release"].includes(method)), ["launchCheck", "launchCheck", "openForSsh", "launchCheck", "release"]);
  assert.ok(failure, "the run's result is its check's");
  assert.match(JSON.stringify(ends), /"result":"failed".*TS2322/);
  assert.deepEqual(started.filter(name => name.includes("step=")), ["run-1:step=build"], "not the checks before it");
  assert.ok(released.includes("run-1:step=build"));
});

test("its machine has the size the check's step asks for", async () => {
  const sizes = async (node: Node) => {
    const seen = new Set<unknown>();
    const { said } = await look({ check: node.id }, { plan: plan(node), onContainer: (name, _, args) => {
      if (name.includes(`step=${node.id}`)) for (const argument of args) { const size = (argument as { readonly instance?: { readonly memoryMib?: number } } | undefined)?.instance?.memoryMib; if (size) seen.add(size); }
    } });
    assert.equal((said[0] as { is: string }).is, "open");
    return [...seen];
  };
  assert.deepEqual(await sizes({ id: "build", container: { memory: "6 GiB" } }), [6144]);
  assert.deepEqual(await sizes({ id: "build" }), [4096]);
});

test("one that passes this time opens nothing", async () => {
  const { said, failure, commands, released } = await look({ check: "build" }, { exitCode: 0 });
  assert.equal(failure, undefined);
  assert.deepEqual([said, commands.length], [[], 1]);
  assert.ok(released.includes("run-1:step=build"));
});

test("what ships, asks a person, or uses secrets without a yes is refused before anything runs", async () => {
  const cases: ReadonlyArray<readonly [string, Node, object, RegExp]> = [
    ["the deploy token", { id: "deploy", secrets: ["CLOUDFLARE_API_TOKEN"] }, { yes: true }, /^deploy ships: ci ssh doesn't open it$/],
    ["the host's own secrets", { id: "deploy", secrets: ["HOST_DEPLOY_TOKEN"] }, { yes: true }, /^deploy ships/],
    ["an approval", { id: "deploy", asks: true }, { yes: true }, /^deploy waits for an approval/],
    ["a secret", { id: "deploy", secrets: ["NPM_TOKEN"] }, {}, /^deploy uses NPM_TOKEN, .* ci ssh deploy --yes$/],
    ["a name nobody knows", { id: "other" }, {}, /^there is no check deploy\. The checks: other$/],
  ];
  for (const [what, node, more, message] of cases) {
    const { said, commands, started } = await look({ check: "deploy", ...more }, { plan: plan(node) });
    assert.match((said[0] as { message: string }).message, message, what);
    assert.deepEqual([said.length, commands, started.filter(name => name.includes("step="))], [1, [], []], what);
  }
});

test("a workflow that runs whole has no check to open, and doesn't run", async () => {
  const whole = () => JSON.stringify({ plan: { plan: { nodes: [{ id: "made", inline: true, dependencies: [], after: [] }], next: { asked: ["made"], passes: true, checks: [{ id: "made", after: [], runs: ["made"] }] } } } });
  const ran: string[] = [], { said } = await look({ check: "made" }, { plan: whole, onCommand: (_name, command) => { ran.push(command); } });
  assert.match((said[0] as { message: string }).message, /runs whole/);
  assert.ok(!ran.some(command => command.includes("$r run")), ran.join("\n---\n"));
});

test("an approval that only the run finds isn't asked, nor opened", async () => {
  const { said, commands } = await look({ check: "build" }, { exitCode: 4 });
  assert.deepEqual([(said[0] as { is: string }).is, said.length, commands.length], ["refused", 1, 1]);
});

test("with a yes the check has its secret's placeholder, and its open machine nothing", async () => {
  const { said, environments } = await look({ check: "build", yes: true }, { plan: plan({ id: "build", secrets: ["NPM_TOKEN"] }), environment: { EFFECT_CI_SECRET_NPM_TOKEN: JSON.stringify({ value: "npm-canary", hosts: ["registry.npmjs.org"] }) } });
  assert.deepEqual(environments.map(environment => environment.NPM_TOKEN), ["effect-ci-secret-NPM_TOKEN-end", undefined, undefined]);
  assert.deepEqual((said[0] as { unset: unknown }).unset, ["NPM_TOKEN"]);
});

test("it never counts as main's or the queue's: nothing about it is written down, and nothing lands", async () => {
  // The store says yes to everything: this commit landed, and a merge waits for it.
  const written = ["startPlan", "endPlan", "keepPlan", "setAnswered", "setLanded", "takePendingMerge", "add", "minting", "setRunFor"];
  const environment = { ARTIFACTS: { get: async () => ({ [Symbol.dispose]() {}, info: async () => ({ remote: "https://example.invalid/app.git", defaultBranch: "main" }), createToken: async () => ({ plaintext: "t" }) }) },
    EFFECT_CI_ARTIFACTS_NAMESPACE: "effect-ci", EFFECT_CI_DEPLOY_ACCOUNT_ID: "a".repeat(32), EFFECT_CI_RECEIPT_KEY: "k" };
  const repository = `https://${"a".repeat(32)}.artifacts.cloudflare.net/git/effect-ci/app.git`;
  for (const [payload, ssh, event] of [[{ ref: "refs/heads/main" }, {}, "push"], [queued, { base: "main" }, "merge_group"]] as const) for (const exitCode of [0, 1]) {
    const { stored, environments } = await look({ check: "build", ...ssh }, { exitCode, environment, payload: { ...payload, repository } });
    assert.deepEqual(stored.filter(method => written.includes(method)), [], `${event} ${exitCode}`);
    assert.equal(environments[0]!.EFFECT_CI_EVENT, event, "the project sees the event of its push");
  }
});

test("a workflow with an image of its own asks for that image first, and refuses nothing yet", async () => {
  const asked: unknown[] = [], said: unknown[] = [];
  const program = standaloneProgram(".", [], undefined, undefined, undefined, undefined, undefined, { containers: 4, askImage: ask => { asked.push(ask); },
    ssh: { check: "build", say: async says => { said.push(says); }, open: async () => ({ container: "" }) },
    planInIsolate: async () => ({ planned: { plan: { plan: { nodes: [] }, error: { message: `CI_IMAGE_REQUIRED: this workflow runs in the host's "${image}" image (Dockerfile), not "default"` } } }, goals: [], reads: [], dirs: [] }) });
  await Effect.runPromiseExit(CI.run(program.workflow, { output: "silent", ci: true, source: { checkout: Effect.succeed(CI.Workspace.local("/workspace/repository")) } } as never));
  assert.deepEqual([asked.length, said], [1, []]);
});

test("a failed check says how to look inside, in its push's lines and in its JSON; one that ci ssh refuses doesn't", async () => {
  const failed = async (node: Node) => {
    const { ends } = await run({ ref: "refs/heads/feature" }, { plan: plan(node), onLaunch: async ({ stepId }) => stepId === "project workflow" ? undefined : { exitCode: 1, stdout: "", stderr: "broken" } });
    const [name, end] = Object.entries(ends)[0]!, steps = new RunSteps();
    steps.saw("run", { type: "step_started", timestamp: 1, stepName: `start:"${node.id}"-1` });
    steps.saw("run", { type: "step_completed", timestamp: 2, stepName: `${name}-1`, output: end });
    return { lines: checkEndLines(end as never), debug: steps.take().steps[0]!.debug };
  };
  const { lines, debug } = await failed({ id: "build" });
  assert.ok(lines.includes("  look inside: ci ssh build"), lines.join("\n"));
  assert.deepEqual(debug, { command: "ci ssh build" });
  const ships = await failed({ id: "deploy", secrets: ["CLOUDFLARE_API_TOKEN"] });
  assert.deepEqual([ships.lines.filter(line => line.includes("ci ssh")), ships.debug], [[], undefined]);
  assert.equal(sshCommand("unit 1 of 2"), "ci ssh 'unit 1 of 2'");
});

/** The machine's own scripts, in a folder instead of a machine. */
const machine = (work: (at: string, sh: (script: string, env?: Record<string, string>) => string) => void) => {
  const at = mkdtempSync(join(tmpdir(), "effect-ci-ssh-"));
  try {
    mkdirSync(join(at, "bin")); mkdirSync(join(at, "ci-shell.in")); mkdirSync(join(at, "proc/7"), { recursive: true });
    if (process.platform === "darwin") { writeFileSync(join(at, "bin/stat"), "#!/bin/sh\nexec /usr/bin/stat -f %a \"$3\"\n"); chmodSync(join(at, "bin/stat"), 0o755); }
    work(at, (script, env = {}) => execFileSync("sh", ["-c", script.replaceAll("/tmp/ci-shell", `${at}/ci-shell`).replaceAll('"/proc/', `"${at}/proc/`)], { cwd: at, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], env: { ...process.env, PATH: `${at}/bin:${process.env.PATH}`, ...env }, timeout: 20_000 }));
  } finally { rmSync(at, { recursive: true, force: true }); }
};

test("a shell that is still there when the machine stops reads why", () => {
  const waits = { first: 60, next: 0, idle: 600, most: 3540 };
  for (const [typed, more, why] of [[700, {}, "nobody typed for 10 minutes"], [0, { most: 2 }, "it was open for an hour"]] as const) machine((at, sh) => {
    const terminal = join(at, "terminal"), seconds = Date.now() / 1000 - typed;
    writeFileSync(join(at, "proc/7/stat"), `7 (ci-shell) ${Array.from({ length: 30 }, (_, field) => field + 3).join(" ")}\n`);
    writeFileSync(join(at, "ci-shell.in/7"), `22 ${terminal}\n`);
    writeFileSync(terminal, ""); utimesSync(terminal, seconds, seconds);
    sh(waitForSsh({ ...waits, ...more }));
    assert.equal(readFileSync(terminal, "utf8"), `\r\nThis machine stops: ${why}\r\n`);
  });
});

test("npm in the shell has no setting that is for pnpm alone; a pnpm project keeps it", () => {
  for (const pnpm of [false, true]) machine((at, sh) => {
    if (pnpm) writeFileSync(join(at, "pnpm-lock.yaml"), "");
    sh(writeSshShell, { npm_config_store_dir: "store", pnpm_config_store_dir: "store" });
    assert.equal(sh(`/tmp/ci-shell 'echo "$npm_config_store_dir,$pnpm_config_store_dir"'`), pnpm ? "store,store\n" : ",store\n");
  });
});

// The route: what `ci ssh` asks, and the run it gets.
const [first, second] = ["b".repeat(40), "c".repeat(40)];
const host = ({ has = [second], landed = false, going = {} as Record<string, string>, refused = undefined as string | undefined } = {}) => {
  const created: { id: string; params: Record<string, unknown> }[] = [], runs = new Map<string, string>();
  const index = new Proxy({} as Record<string, unknown>, { get: (_, method: string) => method === "then" ? undefined : async (...args: string[]) => method === "runFor" ? runs.get(args[1]!) : method === "setRunFor" ? void runs.set(args[1]!, args[2]!)
    : method === "landed" ? landed : method === "budgetNotice" ? { lines: refused ? [refused] : [], ...(refused ? { refused } : {}) } : undefined });
  const exports = { Host: { getByName: () => index }, EffectCIWorkflow: { create: async (made: never) => { created.push(made); }, get: async (id: string) => ({ status: async () => ({ status: going[id] ?? "running" }) }) } };
  const environment = { EFFECT_CI_API_TOKEN: "key", EFFECT_CI_ARTIFACTS_NAMESPACE: "effect-ci", EFFECT_CI_DEPLOY_ACCOUNT_ID: "the-account", ARTIFACTS: { get: async (name: string) => {
    if (name !== "app") throw new Error("none");
    return { [Symbol.dispose]() {}, info: async () => ({ remote: "https://example.invalid/app.git", defaultBranch: "main" }), readCommit: async (commit: string) => has.includes(commit) ? { parents: [] } : null };
  } } };
  const ask = async (body: object = {}, headers: Record<string, string> = {}) => {
    const response: Response = await worker.fetch(new Request("https://host.example/ssh", { method: "POST", headers: { authorization: "Bearer key", "content-type": "application/json", ...headers },
      body: JSON.stringify({ repo: "app", branch: "feature", commits: [first, second], check: "build", accounts: ["the-account"], ...body }) }), environment, { exports, waitUntil() {} });
    return { status: response.status, body: response.headers.get("content-type")?.includes("json") ? await response.json() as Record<string, unknown> : {} };
  };
  return { ask, created, going };
};

test("the route runs the last commit that was pushed, once: the next command joins it while it goes", async () => {
  const { ask, created, going } = host();
  const { body } = await ask();
  assert.equal(body.commit, second, "the newest commit was never pushed");
  assert.deepEqual([created.length, created[0]!.id, created[0]!.params], [1, body.run, { trigger: "remote", repository: "https://example.invalid/app.git", revision: second, ref: "refs/heads/feature", ssh: { check: "build" } }]);
  assert.deepEqual((await ask()).body, { ...body, joined: true });
  going[body.run as string] = "errored";
  const again = (await ask()).body;
  assert.ok(again.run !== body.run && !again.joined);
});

test("a commit that waits to land runs as the queue's, never with the queue's own parameter; one that landed as main's", async () => {
  const waits = host(), lands = host({ landed: true });
  await waits.ask({ branch: "main", yes: true });
  assert.deepEqual([waits.created[0]!.params.ref, waits.created[0]!.params.ssh, "queue" in waits.created[0]!.params], [`refs/effect-ci/queue/main/${second}`, { check: "build", yes: true, base: "main" }, false]);
  await lands.ask({ branch: "main" });
  assert.deepEqual([lands.created[0]!.params.ref, lands.created[0]!.params.ssh], ["refs/heads/main", { check: "build" }]);
});

test("the route refuses strangers, other accounts, a used-up budget and what it can't read", async () => {
  const cases: ReadonlyArray<readonly [number, Parameters<typeof host>[0], object, Record<string, string>?]> = [
    [401, {}, {}, { authorization: "Bearer other" }], [401, {}, {}, { origin: "https://elsewhere.example" }], [401, {}, {}, { "content-type": "text/plain" }],
    [403, {}, { accounts: ["another"] }], [402, { refused: "used up" }, {}], [404, { has: [] }, {}], [404, {}, { repo: "none" }], [400, {}, { commits: ["HEAD"] }], [400, {}, { repo: "../x" }],
  ];
  for (const [status, on, body, headers] of cases) {
    const { ask, created } = host(on);
    assert.deepEqual([(await ask(body, headers)).status, created.length], [status, 0], JSON.stringify([on, body, headers]));
  }
});
