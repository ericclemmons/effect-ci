/**
 * PERF-PLAN option C: plan a project with no Container. The host reads `.agents/ci.ts` and the
 * files it imports from the pushed commit, strips their types, and evaluates them in a Dynamic
 * Worker with no bindings, no environment and no network (`globalOutbound: null`), beside the
 * host's own copy of @effect-ci/ci and effect (plan-sdk.generated.ts, as the CLI's sdk-loader
 * resolves them). Project code never runs in the host Worker itself.
 *
 * Anything it can't load this way (an npm dependency, a non-literal dynamic import, a file over
 * the limits) returns undefined, and the host plans in a Container as before.
 */
// sucrase, bundled into one ESM module by scripts/plan-sdk.mjs.
import { transform } from "./ts-strip.generated.js";
import { planSdkModules, planSdkVersion } from "./plan-sdk.generated.ts";
import type { EventSpec } from "./plan-runtime.ts";

export interface IsolatePlan {
  /** planScript's output: { plan: { plan }, targets }. */
  readonly planned: unknown;
  /** Every path the evaluation read, found or not: what a later commit must leave alone to reuse it. */
  readonly reads: ReadonlyArray<string>;
  /** Where the time went: reading and stripping the files, then loading and evaluating them. */
  readonly timings?: { readonly readMs: number; readonly evaluateMs: number };
}

const limits = { files: 64, bytes: 1024 * 1024 };
const importPattern = /(\bimport\s*(?:[\w*{}\s,$]+\s*from\s*)?|\bexport\s*(?:\*\s*(?:as\s+[\w$]+\s*)?|\{[^}]*\}\s*)from\s*|\bimport\s*\(\s*)(["'])([^"']+)\2/g;

const normalize = (path: string) => {
  const parts: Array<string> = [];
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") { if (!parts.pop()) return undefined; } else parts.push(part);
  }
  return parts.join("/");
};
const relative = (from: string, to: string) => {
  const up = from.split("/").length - 1;
  return `${up ? "../".repeat(up) : "./"}${to}`;
};

/** The SDK module a bare specifier names, the way sdk-loader.ts resolves it; undefined for anything else. */
const sdkModule = (specifier: string): string | undefined => {
  if (/^(@effect-ci\/ci|effect-ci)$/.test(specifier)) return "sdk/ci/index.js";
  if (/^(@effect-ci\/ci|effect-ci)\/internal$/.test(specifier)) return "sdk/ci/internal.js";
  if (specifier === "effect") return "sdk/effect/index.js";
  const match = /^effect\/([A-Za-z0-9]+)$/.exec(specifier);
  return match && planSdkModules[`sdk/effect/${match[1]}.js`] !== undefined ? `sdk/effect/${match[1]}.js` : undefined;
};

const sdkImport = /(?:\bimport|\bexport)\s*(?:[\w*{}\s,$]+?\s*from\s*)?["'](\.[^"']+)["']|\bimport\s*\(\s*["'](\.[^"']+)["']\s*\)/g;
const closures = new Map<string, ReadonlyArray<string>>();
/** The SDK modules `roots` reach: the sandbox loads only these (a ci.ts importing @effect-ci/ci needs ~90 of 318). */
const sdkClosure = (roots: ReadonlyArray<string>): ReadonlyArray<string> => {
  const key = [...roots].sort().join("\n");
  const known = closures.get(key);
  if (known) return known;
  const seen = new Set<string>();
  const pending = [...roots];
  while (pending.length) {
    const name = pending.pop()!;
    if (seen.has(name) || planSdkModules[name] === undefined) continue;
    seen.add(name);
    for (const match of planSdkModules[name]!.matchAll(sdkImport)) pending.push(normalize(`${name.split("/").slice(0, -1).join("/")}/${match[1] ?? match[2]}`) ?? "");
  }
  const closure = [...seen].sort();
  closures.set(key, closure);
  return closure;
};

const mainModule = (entry: string) => `import { WorkerEntrypoint } from "cloudflare:workers";
import { planProgram } from "./sdk/runtime.js";
import * as project from "./${entry}";
export class Planner extends WorkerEntrypoint {
  async plan(goals, cwd, event) { return JSON.stringify(await planProgram(project, goals, cwd, event)); }
}
`;

export const planInIsolate = async (options: {
  readonly loader: WorkerLoader;
  /** A file of the pushed commit, by repository path; undefined when it doesn't exist. */
  readonly readFile: (path: string) => Promise<string | undefined>;
  readonly workflowPath?: string;
  readonly goals: ReadonlyArray<string>;
  readonly cwd: string;
  /** The run's event: a CI.on workflow plans the handler for its tag. */
  readonly event?: EventSpec;
}): Promise<IsolatePlan | undefined> => {
  const entry = options.workflowPath ?? ".agents/ci.ts";
  const started = Date.now();
  const modules: Record<string, { js: string }> = {};
  const reads: Array<string> = [];
  let bytes = 0;
  const pending = [entry];
  const sdkRoots = new Set(["sdk/runtime.js"]);
  while (pending.length) {
    const path = pending.pop()!;
    if (modules[`project/${path}`] || reads.includes(path)) continue;
    if (reads.length >= limits.files) return undefined;
    reads.push(path);
    const source = await options.readFile(path);
    if (source === undefined || (bytes += source.length) > limits.bytes) return undefined;
    let code: string;
    try {
      code = /\.[mc]?tsx?$/.test(path)
        ? transform(source, { transforms: ["typescript"], disableESTransforms: true, keepUnusedImports: false }).code
        : source;
    } catch { return undefined; }
    let unsupported = false;
    code = code.replace(importPattern, (whole, prefix: string, quote: string, specifier: string) => {
      if (specifier.startsWith(".")) {
        const target = normalize(`${path.split("/").slice(0, -1).join("/")}/${specifier}`);
        if (!target) { unsupported = true; return whole; }
        pending.push(target);
        return `${prefix}${quote}${relative(`project/${path}`, `project/${target}`)}${quote}`;
      }
      const sdk = sdkModule(specifier);
      if (!sdk) { unsupported = true; return whole; }
      sdkRoots.add(sdk);
      return `${prefix}${quote}${relative(`project/${path}`, sdk)}${quote}`;
    });
    // A dynamic import of a computed specifier can't be resolved ahead of time.
    if (unsupported || /\bimport\s*\(\s*[^"'\s)]/.test(code) || /\brequire\s*\(/.test(code)) return undefined;
    modules[`project/${path}`] = { js: code };
  }
  const read = Date.now();
  const sources = { "main.js": { js: mainModule(`project/${entry}`) }, ...modules };
  const id = `plan-${planSdkVersion}-${await digest(JSON.stringify(sources))}`;
  const worker = options.loader.get(id, async () => ({
    compatibilityDate: "2026-10-07", compatibilityFlags: ["nodejs_compat"],
    mainModule: "main.js",
    modules: { ...Object.fromEntries(sdkClosure([...sdkRoots]).map(name => [name, { js: planSdkModules[name]! }])), ...sources },
    // Nothing to reach: no bindings, no environment, no outbound network.
    env: {}, globalOutbound: null,
    limits: { cpuMs: 2_000, subRequests: 0 },
  }));
  const planner = worker.getEntrypoint("Planner") as unknown as { plan(goals: ReadonlyArray<string>, cwd: string, event?: EventSpec): Promise<string> };
  try {
    const planned = JSON.parse(await planner.plan([...options.goals], options.cwd, options.event));
    return { planned, reads, timings: { readMs: read - started, evaluateMs: Date.now() - read } };
  } catch { return undefined; }
};

const digest = async (text: string) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)))]
  .slice(0, 12).map(byte => byte.toString(16).padStart(2, "0")).join("");
