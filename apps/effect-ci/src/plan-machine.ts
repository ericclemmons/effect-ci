// The plan sandbox's globals (plan-isolate.ts), set before the project loads. What differs between
// this Worker and a plan Container is refused as it's used (plan-files.ts `refuse`), so the project
// never takes a branch for the wrong machine: the network, the process, other environment variables.
import { refuse } from "./plan-files.ts";

/** The globals of the plan Container's Node.js. */
const nodeGlobals = new Set(("AbortController AbortSignal AggregateError Array ArrayBuffer AsyncDisposableStack Atomics BigInt BigInt64Array BigUint64Array Blob Boolean " +
  "BroadcastChannel Buffer ByteLengthQueuingStrategy CloseEvent CompressionStream CountQueuingStrategy Crypto CryptoKey CustomEvent DOMException DataView Date " +
  "DecompressionStream DisposableStack Error EvalError Event EventTarget File FinalizationRegistry Float16Array Float32Array Float64Array FormData Function Headers " +
  "Infinity Int16Array Int32Array Int8Array Intl Iterator JSON Map Math MessageChannel MessageEvent MessagePort NaN Navigator Number Object Performance " +
  "PerformanceEntry PerformanceMark PerformanceMeasure PerformanceObserver PerformanceObserverEntryList PerformanceResourceTiming Promise Proxy RangeError " +
  "ReadableByteStreamController ReadableStream ReadableStreamBYOBReader ReadableStreamBYOBRequest ReadableStreamDefaultController ReadableStreamDefaultReader " +
  "ReferenceError Reflect RegExp Request Response Set SharedArrayBuffer String SubtleCrypto SuppressedError Symbol SyntaxError TextDecoder TextDecoderStream " +
  "TextEncoder TextEncoderStream TransformStream TransformStreamDefaultController TypeError URIError URL URLPattern URLSearchParams Uint16Array Uint32Array " +
  "Uint8Array Uint8ClampedArray WeakMap WeakRef WeakSet WebAssembly WebSocket WritableStream WritableStreamDefaultController WritableStreamDefaultWriter " +
  "atob btoa clearImmediate clearInterval clearTimeout console crypto decodeURI decodeURIComponent encodeURI encodeURIComponent escape eval fetch " +
  "global globalThis isFinite isNaN navigator parseFloat parseInt performance process queueMicrotask setImmediate setInterval setTimeout structuredClone " +
  "undefined unescape").split(" "));
/** In both, but not the same: reaching for one is the refusal. */
const machine = { navigator: "reads navigator, the machine it plans on", WebAssembly: "runs WebAssembly as it plans", WebSocket: "opens a WebSocket as it plans" };

/** Variables a plan Container has beside the run's own: its image's (Dockerfile.standalone), its shell's, Cloudflare's. */
const container = /^(PATH|HOME|HOSTNAME|PWD|OLDPWD|SHLVL|SHELL|TERM|USER|LOGNAME|LANG|LC_\w+|TZ|TMPDIR|DEBIAN_FRONTEND|_|NODE_\w+|YARN_VERSION|npm_\w+|CF_\w+|CLOUDFLARE_\w+|EFFECT_CI_\w+)$/;
/** Not set in any: read by the SDK itself. A CI.image may set the others, so they're only known unset in the default one. */
const unset = /^(GITHUB_\w+|EFFECT_CI_(EVENT|EVENT_PAYLOAD|EVENT_FD|ENV|TRACE|TRACED)|FSPY|NO_COLOR|FORCE_COLOR|NODE_DISABLE_COLORS)$/;
const environment = (values: Record<string, string>) => {
  const known = (name: string | symbol) => typeof name === "symbol" || Object.hasOwn(values, name) || unset.test(name) || (values.EFFECT_CI_IMAGE === "default" && !container.test(name))
    || refuse(`reads the environment variable ${name}, which only its Container knows`);
  return new Proxy(values, {
    get: (target, name) => { known(name); return target[name as string]; },
    has: (target, name) => { known(name); return name in target; },
    getOwnPropertyDescriptor: (target, name) => { known(name); return Object.getOwnPropertyDescriptor(target, name); },
    ownKeys: () => refuse("lists its environment variables, which only its Container knows"),
  });
};

const only = (what: string, known: Record<string, unknown>) => new Proxy(known, {
  get: (target, name) => typeof name === "symbol" || Object.hasOwn(target, name) ? target[name as string] : refuse(`reads ${what}.${name}, which only its Container knows`),
  has: (target, name) => typeof name === "symbol" || Object.hasOwn(target, name) || refuse(`reads ${what}.${name}, which only its Container knows`),
  ownKeys: () => refuse(`lists ${what}, which only its Container knows`),
});
const output = { isTTY: false, write: () => true };

export const enter = (cwd: string, variables: Record<string, string>): void => {
  const real = process;
  const define = (name: string, value: PropertyDescriptor) => Object.defineProperty(globalThis, name, { configurable: true, ...value });
  for (let from: object | null = globalThis; from && from !== Object.prototype; from = Object.getPrototypeOf(from))
    for (const name of Object.getOwnPropertyNames(from)) if (!nodeGlobals.has(name) && name !== "constructor") delete (from as Record<string, unknown>)[name];
  for (const name of nodeGlobals) if (!(name in globalThis)) define(name, { get: () => refuse(`uses ${name}, which the plan sandbox doesn't have`) });
  for (const [name, reason] of Object.entries(machine)) define(name, { get: () => refuse(reason) });
  define("fetch", { writable: true, value: (input: unknown) => refuse(`uses the network as it plans (fetch ${String((input as Request)?.url ?? input).slice(0, 80)})`) });
  // A Worker makes no code from strings.
  const code = (target: object) => new Proxy(target as () => void, { apply: () => refuse("makes code from a string"), construct: () => refuse("makes code from a string") });
  define("eval", { writable: true, value: code(eval) });
  for (const [name, of] of [["Function", function () {}], ["", async () => {}], ["", function* () {}], ["", async function* () {}]] as const) {
    const prototype = Object.getPrototypeOf(of);
    const constructor = code(prototype.constructor);
    Object.defineProperty(prototype, "constructor", { configurable: true, value: constructor });
    if (name) define(name, { writable: true, value: constructor });
  }
  define("process", { writable: true, value: only("process", {
    env: environment(variables), cwd: () => cwd, platform: "linux", stdout: output, stderr: output,
    nextTick: real.nextTick.bind(real), hrtime: real.hrtime, emitWarning: () => {},
    // Effect's own, for its fibers.
    getBuiltinModule: (name: string) => name === "node:async_hooks" ? real.getBuiltinModule(name) : refuse(`loads ${name} with process.getBuiltinModule`),
  }) });
};

type Exports = Record<string, unknown>;
/** A project module as the host sends it: its code as a function, and the module each specifier in it names. */
export interface ProjectModule {
  readonly run: (exports: Exports, require: (specifier: string) => unknown, load: (specifier: string) => Promise<unknown>) => Promise<void>;
  /** What it imports, in order: evaluated first, as Node does. */
  readonly imports: ReadonlyArray<string>;
  readonly names: Readonly<Record<string, string>>;
  /** What it exports by name: checked once it ran. */
  readonly exported: ReadonlyArray<string>;
}
/** A module as another one sees it: asking for an export it doesn't have fails in Node, so it's refused. */
const viewOf = (name: string, exports: object) => new Proxy(exports, {
  get: (target, key) => typeof key === "symbol" || key === "then" || key in target ? (target as Exports)[key as string] : refuse(`uses ${key} of ${name}, which doesn't export it`),
});
/** Evaluates `entry` and what it imports here, in the request: at a Worker module's own top level the
 * clock reads 1970, and timers and randomness throw, so ci.ts would take the wrong branch. */
export const evaluate = async (project: Readonly<Record<string, ProjectModule>>, provided: Readonly<Record<string, object>>, entry: string): Promise<Exports> => {
  const modules = new Map<string, { exports: Exports; done?: Promise<object> }>();
  const load = (name: string, from: ReadonlyArray<string>): Promise<object> => {
    if (from.includes(name)) return refuse(`imports ${name.replace("project/", "")} in a circle`);
    const known = modules.get(name);
    if (known) return known.done!;
    const made: { exports: Exports; done?: Promise<object> } = { exports: {} };
    modules.set(name, made);
    return made.done = (async () => {
      const own = provided[name];
      if (own) return viewOf(name, Object.defineProperty({ ...own }, "__esModule", { value: true }));
      const module = project[name]!;
      const ready = new Map<string, object>();
      for (const specifier of module.imports) ready.set(specifier, await load(module.names[specifier]!, [...from, name]));
      await module.run(made.exports, specifier => ready.get(specifier) ?? refuse(`calls require(${JSON.stringify(specifier)}), which an ES module doesn't have`),
        async specifier => load(module.names[specifier]!, []));
      for (const missing of module.exported) if (!(missing in made.exports)) refuse(`exports ${missing} in a way the plan sandbox doesn't load`);
      // In name order, as an ES module lists its exports.
      const all = Object.entries(Object.getOwnPropertyDescriptors(made.exports)).filter(([key]) => key !== "__esModule").sort(([a], [b]) => a < b ? -1 : 1);
      for (const [key, value] of all) { delete made.exports[key]; Object.defineProperty(made.exports, key, value); }
      return viewOf(name.replace("project/", ""), made.exports);
    })();
  };
  await load(entry, []);
  return modules.get(entry)!.exports;
};
