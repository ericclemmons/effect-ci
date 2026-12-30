// Plays which check gets which secret, on the way it takes: ci.ts is planned, the host's run hands each check's Container its variables, that
// Container's Object holds the real values back, the step runs with what is left, and what it sends passes the Object again. All of it is the
// real code. Played here: Cloudflare's Workflow and Container, and the internet.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as CI from "@effect-ci/ci";
import * as Effect from "effect/Effect";
import { secrets, type Asks, type Finds, type Gets, type inOneCheck, type Kept, type Machine, type opens, type Secret, type Sends } from "../../domain/access/scenes.ts";
import { planProgram } from "../../src/plan-runtime.ts";
import { run, WorkspaceContainer } from "../../src/standalone-run.test-support.ts";

/** The host's log, and the CLI's. */
console.info = console.warn = console.error = console.log = () => {};

type On = keyof Finds;
type Env = Readonly<Record<string, string>>;
const account = "a".repeat(32), commit = "c".repeat(40);
/** Invented, and with what an address has to escape. */
const kept: ReadonlyArray<readonly [string, Kept]> = Object.entries(secrets);
const stored = kept.flatMap(([name, how]) => typeof how === "object" ? [{ name, hosts: how.mayGoTo }] : []);
const real: Env = Object.fromEntries(kept.filter(([, how]) => how !== "nobody set it").map(([name]) => name).map(name => [name, `made-up/${name.toLowerCase()}+value=`]));
const environment = { EFFECT_CI_ARTIFACTS_NAMESPACE: "effect-ci", EFFECT_CI_DEPLOY_ACCOUNT_ID: account, CLOUDFLARE_DEPLOY_TOKEN: real.CLOUDFLARE_API_TOKEN, EFFECT_CI_SECRET_HOST_DEPLOY_TOKEN: real.HOST_DEPLOY_TOKEN, EFFECT_CI_SECRET_DOCKER_TOKEN: real.DOCKER_TOKEN,
  ...Object.fromEntries(stored.map(({ name, hosts }) => [`EFFECT_CI_SECRET_${name}`, JSON.stringify({ value: real[name], hosts })])),
  ARTIFACTS: { get: async () => ({ [Symbol.dispose]() {}, info: async () => ({ remote: "https://example.invalid/shop.git", defaultBranch: "main" }), createToken: async () => ({ plaintext: "made-up-read-token" }) }) } };
const pushed: Readonly<Record<On, object>> = {
  // A commit that main has too: only its being on main counts.
  aBranch: { ref: "refs/heads/feature" },
  aChangeInLineForMain: { ref: `refs/effect-ci/queue/main/${commit}`, queue: { base: "main" } },
  mainPushedAroundTheHost: { ref: "refs/heads/main" }, mainOnceItLanded: { ref: "refs/heads/main" },
};

/** What a check can be a check of. */
export const everyCheck = Object.keys(pushed) as ReadonlyArray<On>;

/** Reads and changes this process's variables, so one after another. */
let turn: Promise<unknown> = Promise.resolve();
const inTurn = <A>(work: () => Promise<A>): Promise<A> => { const mine = turn.then(work); turn = mine.catch(() => undefined); return mine; };

/** A step that asks for a secret, or for none. `see` is one of its commands. */
const step = (name: string, asks: string | undefined, see: (when: string) => Effect.Effect<void, any, any>, optional = false) => CI.step(name, function* () {
  yield* see(`${name}, before`);
  if (asks) yield* (optional ? CI.optional(CI.env(asks)) : CI.env(asks)) as Effect.Effect<any, any, any>;
  yield* see(`${name}, after`);
});
const quiet: Parameters<typeof step>[2] = () => Effect.void;

/** What each check of a run is handed, as its processes would have it, and the Object of its Container. */
const handed = async (steps: ReadonlyArray<ReturnType<typeof step>>, on: On, ssh?: object) => {
  const ref = (pushed[on] as { ref: string }).ref, plan = JSON.stringify(await planProgram({ default: CI.workflow("ci", function* () { yield* CI.all(steps); }) }, [], tmpdir(), { name: on === "aChangeInLineForMain" ? "merge_group" : "push", ref }));
  const given: Record<string, Env> = {}, elsewhere: unknown[] = [];
  const { said, failure } = await run({ repository: `https://${account}.artifacts.cloudflare.net/git/effect-ci/shop.git`, revision: commit, ...pushed[on], ...(ssh ? { ssh } : {}) }, {
    environment, plan: () => plan, store: { landed: async () => on !== "mainPushedAroundTheHost" && on !== "aChangeInLineForMain", landings: async () => [], forRepository: async () => [],
      seal: async (values: object) => Object.fromEntries(Object.keys(values).map(name => [name, "sealed"])) },
    onContainer: (_, method, args: ReadonlyArray<any>) => {
      if (method === "launchCheck" && args[0].stepId !== "project workflow" && args[0].command.startsWith("# effect-ci run ")) { given[args[0].stepId] = args[4]; elsewhere.push([args.slice(0, 4), args.slice(5)]); }
      else elsewhere.push([method, args]);
    },
    ...(ssh ? { onLaunch: async launch => launch.command.startsWith("# effect-ci run ") ? { exitCode: 1, stdout: "", stderr: "" } : undefined } : {}) });
  if (!ssh && failure) throw failure;
  // The install, the plan and the rest of what the host tells a Container.
  if (Object.entries(real).some(([name, value]) => JSON.stringify(elsewhere).includes(value) || JSON.stringify(elsewhere).includes(`"${name}":"`))) throw Error("More than the check got a secret");
  // Not even on its way there: only its Object holds the value of a stored one.
  if (Object.values(given).some(env => [...stored.map(({ name }) => name), "DOCKER_TOKEN"].some(name => env[name]?.includes(real[name]!)))) throw Error("A check was handed the value itself");
  return { given, said: said as ReadonlyArray<{ readonly is: string }> };
};

/** The Container's Object, and the way out of its Container. */
const container = async (given: Env) => {
  const out = new Map<string, (request: Request) => Promise<Response>>(), kept = new Map<string, unknown>(), object = Object.create(WorkspaceContainer.prototype), stopped = () => ({});
  Object.defineProperties(object, { env: { value: environment }, ctx: { value: { id: "container", storage: { get: async (key: string) => kept.get(key), put: async (key: string, value: unknown) => { kept.set(key, value); }, delete: async (key: string) => kept.delete(key) },
    container: { running: true, exec: async () => ({ output: async () => ({ exitCode: 0 }) }), interceptOutboundHttp: async () => {}, interceptOutboundHttps: async (host: string, way: (request: Request) => Promise<Response>) => { out.set(host, way); } },
    exports: { CredentialOutbound: stopped, TaskCacheOutbound: stopped,
      DeployOutbound: ({ props }: any) => (request: Request) => object.deploymentFetch(request, props.capability), SecretOutbound: ({ props }: any) => (request: Request) => object.secretFetch(request, props.capability) } } } });
  const sees: Env = await object.configureOutbound(given) ?? given;
  return { sees, out, 
    // Whatever runs in it then, also with what the check was handed.
    open: async () => { await object.openForSsh(); await object.configureOutbound(given); } };
};

const kind = (name: string, value: string | undefined): Gets => !value ? "nothing" : value.includes(real[name]!) ? "the real value" : "a placeholder";

/** Runs the workflow as the check's own process does. What each `see` found in its command's variables, by name. */
const runs = (work: (see: Parameters<typeof step>[2]) => () => Generator<any, any, any>, env: Env) => inTurn(async () => {
  const at = mkdtempSync(join(tmpdir(), "effect-ci-access-")), before = process.env, seen: Record<string, Env> = {};
  process.env = { PATH: before.PATH, HOME: at, ...env, EFFECT_CI_HOST_WORKSPACE: "1" };
  const names = [...Object.keys(real), "GITHUB_TOKEN"];
  const see = (when: string) => Effect.gen(function* () {
    const file = join(at, `${Object.keys(seen).length}-${when}`);
    seen[when] = {};
    yield* CI.Workspace.local(at).exec(`{ ${names.map(name => `echo "$${name}"`).join("; ")}; } > '${file}'`, { trace: false } as never);
    const lines = readFileSync(file, "utf8").split("\n");
    seen[when] = Object.fromEntries(names.map((name, index) => [name, lines[index]!]));
  });
  try {
    const failed = await CI.runPromise(CI.workflow("ci", work(see)), { output: "silent" }).then(() => undefined, (error: Error) => error);
    return { seen, failed };
  } finally { process.env = before; rmSync(at, { recursive: true, force: true }); }
});

/** What a check finds when it asks: a row of `given`. */
export const finds = async (asks: Asks, on: On): Promise<Gets> => {
  const beside = asks.asksFor === "nothing", name: Secret = asks.asksFor === "nothing" ? asks.besideOneThatAsksFor : asks.asksFor, optional = asks.asksFor !== "nothing" && asks.onlyIfSet === true;
  const { given } = await handed([step("asks", name, quiet, optional), ...(beside ? [step("beside", undefined, quiet)] : [])], on), check = beside ? "beside" : "asks";
  // The step may leave it alone, but its whole check could read it.
  for (const other of Object.keys(real)) if (given[check]![other] && (beside || other !== name)) throw Error(`the check was handed ${other}`);
  // The host makes a deploy token for each check that may have it, and tells the check which account it is for.
  if (name !== "CLOUDFLARE_API_TOKEN" && given[check]!.CLOUDFLARE_ACCOUNT_ID) throw Error("A deploy token was made that nobody asked for");
  const { sees } = await container(given[check]!);
  const { seen, failed } = await runs(see => function* () { yield* step(check, beside ? undefined : name, see, optional); }, sees);
  const after = seen[`${check}, after`];
  // It says why: this run may not have it, or nobody set it.
  const how: Kept = secrets[name], why = how === "nobody set it" || how === "stored without a host it may go to" ? "isn't set on this host" : typeof how === "object" && how.onlyForTheHost ? "is the host's own" : "is withheld from this run";
  if (!after) { if (!failed?.message.includes(`${name} ${why}`) || Object.values(sees).some(value => value.includes(real[name] ?? "\0"))) throw failed ?? Error("it neither ran nor failed"); return "its step fails"; }
  if (failed) throw failed;
  for (const [other, value] of Object.entries(after)) if (value && other !== name) throw Error(`it has ${other} too`);
  return kind(name, after[name]);
};

/** `inOneCheck`: a workflow that no host can split into several checks gets all it asks for in one process. */
export const inOneCheckFinds = async (): Promise<typeof inOneCheck> => {
  const { given } = await handed([step("asks", "NPM_TOKEN", quiet)], "aBranch"), { sees } = await container(given.asks!);
  const { seen, failed } = await runs(see => function* () {
    yield* step("first", undefined, see);
    yield* Effect.all([step("asks", "NPM_TOKEN", see), step("beside", undefined, see)], { concurrency: "unbounded" });
    yield* step("last", undefined, see);
  }, sees);
  if (failed) throw failed;
  const found = (when: string) => kind("NPM_TOKEN", seen[when]!.NPM_TOKEN);
  return { "the step that asks, before it does": found("asks, before"), "the step that asks, from then on": found("asks, after"), "a step before it": found("first, after"), "a step beside it": found("beside, after"), "a step after it": found("last, after") };
};

/** What the internet gets of a secret that `who` sends `how`: a row of `arrives`. */
export const arrivesAs = async ({ secret: name, from, in: part, to: first, whichSendsItOnTo: next }: Omit<Sends, "arrives">): Promise<Sends["arrives"]> => {
  const asks = from !== "a check that asked for nothing, and guessed its placeholder", { given } = await handed([step("asks", asks ? name : undefined, quiet)], "mainOnceItLanded");
  const { sees, out, open } = await container(given.asks!), has = sees[name] ?? (asks ? undefined : `effect-ci-secret-${name}-end`);
  if (!has || has.includes(real[name]!)) throw Error(`${from} has ${has}`);
  if (from === "a machine that ci ssh opened, once it had it") await open();
  const got: Request[] = [];
  return inTurn(async () => {
    const before = globalThis.fetch;
    // Its answer has the address it was asked in it, in small letters too.
    const small = (address: string) => address.replace(/%[0-9A-F]{2}/g, code => code.toLowerCase());
    globalThis.fetch = (async (input: Request) => { got.push(input.clone() as Request); return next && got.length === 1 ? Response.redirect(`${next}${small(new URL(input.url).search)}&from=${encodeURIComponent(input.url)}`, 302) : new Response("ok"); }) as typeof fetch;
    try {
      const send = (url: string) => { const request = new Request(url, { redirect: "manual", ...(part === "the body" ? { method: "POST", body: JSON.stringify({ token: has }) } : {}),
        headers: { "content-type": "application/json", ...(part === "a header" ? { authorization: `Bearer ${has}` } : part === "Git's password" ? { authorization: `Basic ${btoa(`x:${has}`)}` } : {}) } });
        // Only the hosts of a secret lead past the Object. It must refuse by itself all the same.
        return (out.get(new URL(url).hostname) ?? out.get("registry.npmjs.org")!)(request); };
      const answer = await send(`${first}/client/v4/accounts/${account}/x${part === "the address" ? `/${has}?token=${has}` : ""}`), on = answer.headers.get("location");
      if (on) await send(on);
      if (got.length !== (next ? 2 : 1)) throw Error(`${got.length} requests arrived`);
      if (got.some(({ redirect }) => redirect !== "manual")) throw Error("The host goes where an answer sends it, with the value");
      const last = got[got.length - 1]!, credentials = last.headers.get("authorization") ?? "";
      const text = [decodeURIComponent(decodeURIComponent(last.url)), credentials.startsWith("Basic ") ? atob(credentials.slice(6)) : credentials, await last.text()].join("\n");
      if (text.includes(real[name]!) === text.includes(has)) throw Error(`Both arrived, or neither: ${text}`);
      return text.includes(real[name]!) ? "the real value" : "the placeholder";
    } finally { globalThis.fetch = before; }
  });
};

/** Whether `ci ssh` opens the machine of this check once it failed: a row of `opens`. */
export const sshOpens = async (machine: Machine): Promise<(typeof opens)[number]["ciSshOpensIt"]> => {
  const name = "asksFor" in machine && machine.asksFor !== "nothing" ? machine.asksFor : undefined;
  const build = CI.step("build", function* () {
    if ("waitsFor" in machine) yield* CI.approval({ title: "Ship it?" } as never) as Effect.Effect<any, any, any>;
    if (name) yield* CI.env(name) as Effect.Effect<any, any, any>;
  });
  const opened = async (yes: object) => {
    const { given, said } = await handed([build], "mainOnceItLanded", { check: "build", ...yes }), open = said[0]!.is === "open";
    if (!open && Object.keys(given).length) throw Error("It ran, and then it was refused");
    return open;
  };
  const [plain, asked] = [await opened({}), await opened({ yes: true })];
  if (plain && !asked) throw Error("a yes closed it");
  return plain ? "yes" : asked ? "only after another yes" : "never";
};
