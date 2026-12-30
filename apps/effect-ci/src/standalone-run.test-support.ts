import type { Answered } from "./artifacts-push.ts";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import type { SupersedeOptions } from "../../../packages/cloudflare/src/branch-supersede.ts";
import { planProgram } from "./plan-runtime.ts";

/** The host's real run (EffectCIWorkflow), from its plan to its checks. Only the platform is
 * simulated: the Workflow's steps, Containers that pass every command, and in `host` the
 * account's registry. */
const require = createRequire(import.meta.url);
const plugin = await realpath(new URL("../node_modules/@cloudflare/vite-plugin", import.meta.url));
const { build } = require(require.resolve("esbuild", { paths: [plugin] }));
const directory = await mkdtemp(join(tmpdir(), "effect-ci-run-"));
await build({
  entryPoints: [new URL("standalone-worker.ts", import.meta.url).pathname], outfile: join(directory, "worker.mjs"),
  bundle: true, format: "esm", platform: "node", target: "esnext", conditions: ["workerd", "import"],
  plugins: [{ name: "platform-fixture", setup(b: any) {
    b.onResolve({ filter: /^cloudflare:workers$/ }, () => ({ path: "workers", namespace: "fixture" }));
    b.onResolve({ filter: /repo-browser\/dist\/page\.txt$/ }, () => ({ path: "page", namespace: "fixture" }));
    b.onLoad({ filter: /.*/, namespace: "fixture" }, ({ path }: any) => path === "page" ? { loader: "text", contents: "{}" } : { contents: `
      export class DurableObject { constructor(ctx,env){this.ctx=ctx;this.env=env;} }
      export class WorkerEntrypoint extends DurableObject {}
      export class WorkflowEntrypoint extends DurableObject {}
      export const tracing={startSpan:()=>({spanContext(){},setAttribute(){},end(){}}),withActiveSpan:(_,work)=>work()};
      export const env = {}; export const exports = {};
    ` });
  } }],
});
const { EffectCIWorkflow, WorkspaceContainer, Host, answered, default: worker } = await import(pathToFileURL(join(directory, "worker.mjs")).href);
/** The host's own Object, as deployed. */
export { Host, WorkspaceContainer, worker };
test.after(() => rm(directory, { recursive: true, force: true }));

const example = new URL("../../../examples/supersede-by-inputs/", import.meta.url);
const checks = JSON.stringify(await planProgram(await import(new URL(".agents/ci.ts", example).href), [], example.pathname));
export const image = "image-0123456789ab";

export interface Platform {
  /** What a planning command wrote, in Container `name`. */
  readonly plan?: (name: string) => string;
  readonly planFails?: boolean;
  /** What each check's CLI reports as passed (EFFECT_CI_HOST_EVIDENCE). */
  readonly report?: string;
  readonly environment?: object;
  /** What the Containers' Objects have instead: a secret changed after the run started. */
  readonly objectEnvironment?: object;
  /** The host's own Object. */
  readonly store?: object;
  /** The Object of `exports[name]` called `id`, when it isn't `store`. */
  readonly object?: (name: string, id: string) => object | undefined;
  /** What a check's Container does with the check it was handed, and the supersession its Object gives it; its result, unless it just passes. */
  readonly onLaunch?: (launch: any, supersede: SupersedeOptions, name: string) => Promise<object | void>;
  /** `onLaunch` gets the plan too, which is traced as a check is. Otherwise it just passes. */
  readonly tracesPlan?: boolean;
  /** What Container `name` has at a path of the checkout. Without it, only a plan and evidence. */
  readonly files?: (name: string, path: string) => Promise<string | undefined>;
  /** Answers an approval the run asks for. */
  readonly onApproval?: (name: string, timeout: number) => string;
  /** Whether a Container that asked for an approval is gone by the time the run comes back to it. */
  readonly lost?: () => boolean;
  /** Resolves when the run gets the event that a Container slot is its own. Without it, at once. */
  readonly onSlot?: (type: string) => Promise<void>;
  /** The run waits for the same check in another run: resolves once that ended. */
  readonly onWait?: (type: string) => Promise<void>;
  /** Before each of the Workflow's steps, which waits for it. */
  readonly onStep?: (name: string) => Promise<void> | void;
  /** What a push goes on with once it was answered. Without it, it starts nothing ahead. */
  readonly later?: (work: Promise<unknown>) => void;
  /** Every call to Container `name`. */
  readonly onContainer?: (name: string, method: string, args: ReadonlyArray<unknown>) => void;
  /** Every command, and the Container it runs in: the install that goes with a check's own command, then that. */
  readonly onCommand?: (name: string, command: string) => void;
}

/** Runs `payload`: which Containers started, from which image, and which were released. */
export const run = async (payload: object, { plan = () => checks, planFails = false, environment = {}, objectEnvironment = {}, store = {}, report, onCommand, object: named, onLaunch, onApproval, lost, files, tracesPlan, onSlot, onWait, onStep, onContainer }: Platform = {}, id = "run-1") => {
  const started = new Set<string>(), released = new Set<string>(), calls: string[] = [], background: Promise<unknown>[] = [];
  const results = new Map<string, object>();
  const images = new Map<string, string | undefined>();
  const container = (name: string) => new Proxy({}, { get: (_, method: string) => method === "then" ? undefined : async (...args: any[]) => {
    calls.push(`${name} ${method}`);
    onContainer?.(name, method, args);
    if (method === "release") { released.add(name); return; }
    if (["checkout", "startFork", "checkoutFork", "execute", "launchCheck"].includes(method)) {
      started.add(name);
      const options = args.find(arg => arg && typeof arg === "object" && "instance" in arg && typeof arg.instance === "object" || arg?.setupCommand);
      if (options) images.set(name, options.image);
      const command = method === "launchCheck" ? args[0].command : method === "execute" ? args[0] : undefined;
      if (method === "launchCheck" && args[0].before) onCommand?.(name, args[0].before.command);
      if (command) onCommand?.(name, command);
      if (method === "launchCheck") { const result = !tracesPlan && args[0].stepId === "project workflow" ? undefined : await onLaunch?.(args[0], args[0].supersede && await WorkspaceContainer.supersedeWith({ ...env, ...objectEnvironment }, { exports, parameters: args[0].supersede.context }), name); if (result) results.set(`check-${args[0].id}`, result); }
    }
    if (method === "checkout" || method === "commitLive") return { id: "live:1", name: "checkout", size: 0, checkout: true };
    if (method === "claimLineage" || method === "exists") return true;
    if (method === "openForSsh") return `id of ${name}`;
    if (method === "holds") return !lost?.();
    if (method === "checkpoint") return { id: crypto.randomUUID(), name: args[0], size: 0 };
    if (method === "execute") return { exitCode: 0, stdout: "", stderr: "" };
    if (method === "readFile") return files ? files(name, args[0]) : String(args[0]).includes("effect-ci-plan") ? plan(name) : String(args[0]).includes("host-evidence") ? report : undefined;
    return undefined;
  } });
  const object = new Proxy(store, { get: (target: any, method: string) => method === "then" ? undefined : target[method] ?? (async () => method === "acquire" ? true : undefined) });
  const exports = new Proxy({}, { get: (_, name: string) => ({ getByName: (id: string) => name === "WorkspaceContainer" ? container(id) : named?.(name, id) ?? object, idFromName: (id: string) => id, create: (store as any).create,
    get: (store as any).get }) });
  const ctx = { exports, waitUntil: (p: Promise<unknown>) => { background.push(p); } };
  /** How each check ended, by its step's name. */
  const ends: Record<string, unknown> = {};
  /** What it told `ci ssh`, in order. */
  const said: unknown[] = [];
  const step = { do: async (name: string, a: any, b?: any) => {
      await onStep?.(name);
      const value = await (b ?? a)({ attempt: 1 });
      if (/(?:^|:)check:"/.test(name)) ends[name] = value;
      if (/(?:^|:)ssh:(refused|open|closed)$/.test(name)) said.push(value);
      return value;
    },
    waitForEvent: async (name: string, { type, timeout = Infinity }: { type: string; timeout?: number }) => name.startsWith("approval:") ? { payload: { decision: onApproval?.(name, timeout) }, timestamp: new Date() }
      : name.includes("waits:") ? { payload: await onWait?.(type) }
      : name.startsWith("slot:") ? { payload: await onSlot?.(type) }
      : results.has(type) ? { payload: results.get(type) } : ({ payload: { exitCode: planFails ? 1 : 0, stdout: "", stderr: "" } }) };
  const env = { WorkspaceContainer: { getByName: container, idFromName: (id: string) => id, get: container }, EFFECT_CI_CLI_VERSION: "1.2.3", ...environment };
  let failure: unknown, output: unknown;
  try {
    output = await new EffectCIWorkflow(ctx, env)
      .run({ instanceId: id, timestamp: new Date(), payload: {
        trigger: "remote", repository: "https://example.invalid/app.git", revision: "a".repeat(40), ...payload } }, step);
  } catch (error) { failure = error; }
  await Promise.all(background);
  return { output, started: [...started].sort(), released: [...released].sort(), failure, calls, images, ends, said };
};

/** The green run the host answers `pushed` with, starting none. */
export const answer = async (pushed: Parameters<Answered>[0], platform: Platform): ReturnType<Answered> => answering(platform)(pushed);
export const answering = ({ environment = {}, store = {}, object: named, later }: Platform): Answered => {
  const object = new Proxy(store, { get: (target: any, method: string) => method === "then" ? undefined : target[method] ?? (async () => undefined) });
  const exports = new Proxy({}, { get: (_, name: string) => ({ getByName: (id: string) => named?.(name, id) ?? object, idFromName: (id: string) => id, get: (store as any).get }) });
  return answered({ EFFECT_CI_CLI_VERSION: "1.2.3", ...environment }, exports, undefined, later);
};
