// A plan makes no network call of a step's own: the host's own commands (its plan script, then each check it plans),
// against a server that counts. What the plan can't know because of that, a run decides.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test, { type TestContext } from "node:test";
import * as CIInternal from "@effect-ci/ci/internal";
import { checkCommands, planFailure, planScript, splitPlan, type NextChecks } from "./standalone-program.ts";

const calls: Array<string> = [];
const server = createServer((request, response) => { calls.push(`${request.method} ${request.url}`); response.setHeader("content-type", "application/json"); response.end('{"deploy":true,"list":[1]}'); });
await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
test.after(() => server.close());
const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`, cli = fileURLToPath(new URL("../../../packages/cli/src/hosted.ts", import.meta.url));

/** `ci.ts` with this code, planned as the host plans it, and then its checks, or the whole of it. */
const project = async (t: TestContext, code: string) => {
  const root = mkdtempSync(join(tmpdir(), "effect-ci-plan-calls-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, ".agents"));
  writeFileSync(join(root, "package.json"), '{"name":"calls","private":true,"type":"module"}');
  writeFileSync(join(root, ".agents/ci.ts"), `import * as CI from "effect-ci"
import * as Effect from "effect/Effect"
import * as Redacted from "effect/Redacted"
const answer = Effect.promise(() => fetch("${url}/flags").then(response => response.json()))
const ship = function* () { yield* (yield* CI.workspace).exec("echo SHIPPED") }
${code}`);
  execFileSync("sh", ["-c", "git init -q && git add -A && git -c user.name=t -c user.email=t@example.invalid commit -qm a"], { cwd: root });
  const node = (args: ReadonlyArray<string>, more: object = {}) => new Promise<{ readonly text: string; readonly exit: number | null; readonly calls: number }>(done => {
    calls.length = 0;
    const child = spawn(process.execPath, args, { cwd: root, env: { PATH: process.env.PATH!, HOME: tmpdir(), R: `${process.execPath} ${cli}`, GOALS: "", FLAGS: "", EFFECT_CI_NO_LOCAL: "1", EFFECT_CI_HOST_WORKSPACE: "1", EFFECT_CI_HOSTED_APPROVALS: "1",
      EFFECT_CI_FAILED_CHECKS: "[]", EFFECT_CI_EVENT: "push", GITHUB_REF: "refs/heads/main", NODE_NO_WARNINGS: "1", ...more } });
    let text = "";
    for (const stream of [child.stdout, child.stderr]) stream.on("data", part => { text += part; });
    child.on("close", exit => done({ text: text.replaceAll("$ echo SHIPPED", ""), exit, calls: calls.length }));
  });
  const { text, calls: made } = await node(["--input-type=module", "-e", planScript]);
  const planned: unknown = JSON.parse(/\{"plan".*\}/.exec(text)?.[0] ?? "{}");
  assert.equal(planFailure(planned), undefined, text);
  assert.equal(made, 0, "calls while planning");
  const split = splitPlan(planned, CIInternal.eventFromName("push", { provider: "cloudflare", ref: "refs/heads/main" }))!;
  return { split, checks: (split as NextChecks).checks, run: (goal: string | undefined, more?: object) => node([cli, "run", ...(goal ? [goal] : []), "--format=text"], more) };
};
/** Whatever the answer decides, no plan knows: the workflow runs whole, and does it. */
const whole = async (t: TestContext, code: string) => {
  const { split, run } = await project(t, code);
  assert.ok(!("checks" in split), JSON.stringify(split));
  const { text, exit, calls: made } = await run(undefined);
  assert.equal(exit, 0, text);
  assert.match(text, /SHIPPED/);
  assert.equal(made, 1);
};
const flags = `const flags = CI.step("flags", function* () { return yield* answer })\nconst deploy = CI.step("deploy", ship)\n`;
for (const [name, decides] of Object.entries({ "a field of it": "if (flag.deploy) yield* deploy", "a field it may not have": "if (flag?.deploy) yield* deploy", "having one": "if (flag) yield* deploy",
  "what a plan can't do with an empty one": "for (const _ of flag.list.map(String)) yield* deploy" }))
  test(`the answer of a step's call decides what the workflow does, by ${name}: it runs whole`, t => whole(t, `${flags}export default CI.on({ Push: function* () { const flag = yield* flags; ${decides} } })`));
test("a step returns the answer of a step inside it: the workflow runs whole", t =>
  whole(t, `${flags}const outer = CI.step("outer", function* () { return yield* flags })\nexport default CI.on({ Push: function* () { if ((yield* outer)?.deploy) yield* deploy } })`));
test("a step made after an await returns the answer: the workflow runs whole", t =>
  whole(t, `const flags = CI.step("flags", function* () { return yield* Effect.promise(async () => { await Promise.resolve(); return (await fetch("${url}/flags")).json() }) })\nconst deploy = CI.step("deploy", ship)
export default CI.on({ Push: function* () { if ((yield* flags)?.deploy) yield* deploy } })`));

test("a secret after the call: the host knows of it, and the step gets it", async t => {
  const { checks: [check], run } = await project(t, `const deploy = CI.step("deploy", function* () { yield* answer; yield* CI.env("MY_TOKEN"); yield* ship() })\nexport default CI.on({ Push: () => deploy })`);
  assert.deepEqual(check!.secrets, ["MY_TOKEN"]);
  const { text, exit, calls: made } = await run("--step=deploy", { MY_TOKEN: "a-secret", EFFECT_CI_ENV: "MY_TOKEN" });
  assert.deepEqual([exit, made], [0, 1], text);
  assert.match(text, /SHIPPED/);
});
test("a secret only the answer asks for: the step fails and says what to do, and ships nothing", async t => {
  const { checks: [check], run } = await project(t, `const deploy = CI.step("deploy", function* () { if ((yield* answer).deploy) yield* CI.optional(CI.env("MY_TOKEN")); yield* ship() })\nexport default CI.on({ Push: () => deploy })`);
  assert.deepEqual(check!.secrets, []);
  const { text, exit } = await run("--step=deploy");
  assert.notEqual(exit, 0);
  assert.match(text, /MY_TOKEN\b.*ask for this one before the step's own call/);
  assert.doesNotMatch(text, /SHIPPED/);
});
test("a secret that isn't set, or is withheld: the step says that, not what a plan can't know", async t => {
  const { checks: [check], run } = await project(t, `const deploy = CI.step("deploy", function* () { yield* CI.secret("NOPE"); yield* ship() })\nexport default CI.on({ Push: () => deploy })`);
  assert.deepEqual(check!.secrets, ["NOPE"]);
  for (const [list, says] of [["EFFECT_CI_ENV_UNSET", /NOPE isn't set on this host\. Set it: ci secrets set NOPE --host <where it may go>\.\n/], ["EFFECT_CI_ENV_WITHHELD", /Missing required secret: NOPE\n/]] as const) {
    const { text } = await run("--step=deploy", { [list]: "NOPE" });
    assert.match(text, says);
    assert.doesNotMatch(text, /isn't given to this step|SHIPPED/);
  }
});
test("an approval after the call: the host knows it may be asked, and it is, before the secret and the command after it", async t => {
  const { checks: [check, after], run } = await project(t, `const deploy = CI.step("deploy", function* () { yield* answer; yield* CI.approval({ title: "Ship?" }); yield* CI.env("MY_TOKEN"); yield* ship() })
const announce = CI.step("announce", ship)\nexport default CI.on({ Push: function* () { yield* deploy; yield* announce } })`);
  assert.deepEqual([check!.approval, check!.secrets, check!.question, after!.approval], [true, ["MY_TOKEN"], undefined, true]);
  const { text, exit } = await run("--step=deploy", { MY_TOKEN: "a-secret", EFFECT_CI_ENV: "MY_TOKEN" });
  assert.equal(exit, 4, text);
  assert.match(text, /effect-ci-approval-request::.*"Ship\?"/);
  assert.doesNotMatch(text, /SHIPPED/);
});
test("an approval only the answer asks for: it is still asked", async t => {
  const { run } = await project(t, `const deploy = CI.step("deploy", function* () { if ((yield* answer).deploy) yield* CI.approval({ title: "Ship?" }); yield* ship() })\nexport default CI.on({ Push: () => deploy })`);
  const { text, exit } = await run("--step=deploy");
  assert.equal(exit, 4, text);
  assert.doesNotMatch(text, /SHIPPED/);
});
test("a CI.always step and an untraced command after the call: the check always runs, untraced", async t => {
  const { checks: [check] } = await project(t, `const inner = CI.always(CI.step("inner", function* () { yield* (yield* CI.workspace).exec("true", { trace: false }) }))\nconst deploy = CI.step("deploy", function* () { yield* answer; yield* inner })\nexport default CI.on({ Push: () => deploy })`);
  assert.deepEqual([check!.always, check!.untraced], [true, true]);
});
const asks = `const content = CI.step("content", function* () { return JSON.stringify(yield* answer) }).pipe(CI.always)
`;
const build = (body: string, more = "") => `${asks}${more}const build = CI.step("build", function* () { ${body}; yield* ship() })\nexport default CI.on({ Push: () => build })`;
test("a CI.always step the build asks first is a check of its own, and the build is given its answer", async t => {
  const { checks: [question, check, ...more] } = await project(t, build("yield* content"));
  assert.deepEqual([question!.stepId, question!.answers, question!.always, question!.noReceipts, more.length], ["content", true, true, undefined, 0]);
  assert.deepEqual([check!.stepId, check!.asks, check!.after, check!.always, check!.noReceipts], ["build", ["content"], ["content"], undefined, true]);
  // A receipt of the queue's run says nothing of this run's answer, and this check's own would say nothing of it either.
  const { askedCheck } = checkCommands({ root: ".", reports: true, trusted: true }), evidence = /EFFECT_CI_(?:HOST|TRUSTED)_EVIDENCE=/g;
  assert.equal(askedCheck({ ...check!, given: { content: '"A"' } }).command.match(evidence), null);
  assert.equal(askedCheck(question!).command.match(evidence)?.length, 2);
});
test("asked beside another step, it is a check of its own too: neither waits for the other", async t => {
  const { checks } = await project(t, build("yield* CI.all([CI.step(\"other\", ship), content])"));
  assert.deepEqual(checks.map(({ stepId, asks, always }) => [stepId, asks, always]), [["content", undefined, true], ["build", ["content"], undefined]]);
});
test("a deploy behind that build is given the answer too, and uses it", async t => {
  const { checks } = await project(t, `${asks}const build = CI.step("build", function* () { yield* content; yield* ship() })
const deploy = CI.step("deploy", function* () { yield* build; yield* ship() })\nexport default CI.on({ Push: () => deploy })`);
  assert.deepEqual(checks.map(({ stepId, asks, always }) => [stepId, asks, always]), [["content", undefined, true], ["deploy", ["content"], undefined]]);
});
// In each of these the build may do something else, or with something else, than the answer says.
const other = `const migrate = CI.step("migrate", ship)\n`;
for (const [name, code] of Object.entries({
  "a command before it": build("yield* ship(); yield* content"),
  "another step before it": build("yield* migrate; yield* content", other),
  "a failed answer the build goes on without": build("yield* content.pipe(Effect.catch(() => Effect.void))"),
  "an optional one": build("yield* CI.optional(content)"),
  "one that runs a command": build("yield* content").replace("return JSON", "yield* ship(); return JSON"),
  "one that uses another step": build("yield* content").replace("return JSON", "yield* migrate; return JSON").replace("const content", `${other}const content`),
})) test(`${name}: the build asks for itself, and always runs`, async t => {
  const { checks } = await project(t, code);
  assert.deepEqual(checks.filter(({ answers, asks }) => answers || asks), []);
  const check = checks.find(({ stepId }) => stepId === "build")!;
  assert.equal(check.always, true);
  assert.match(check.why ?? "", /^"content" /);
});
test("a call to an address that is a secret is planned like any other step", async t => {
  const { checks: [check], run } = await project(t, `const deploy = CI.step("deploy", function* () {
  const hook = yield* CI.secret("HOOK")
  if (!(yield* Effect.promise(() => fetch(Redacted.value(hook), { method: "POST" }))).ok) throw Error("not deployed")
})\nexport default CI.on({ Push: () => deploy })`);
  assert.deepEqual([check!.always, check!.approval, check!.untraced, check!.secrets], [undefined, undefined, undefined, ["HOOK"]]);
  const { text, exit, calls: made } = await run("--step=deploy", { HOOK: `${url}/hook`, EFFECT_CI_ENV: "HOOK" });
  assert.deepEqual([exit, made], [0, 1], text);
});
