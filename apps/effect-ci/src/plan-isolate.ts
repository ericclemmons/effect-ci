/**
 * PERF-PLAN option C: plan a project with no Container. The host reads `.agents/ci.ts` and the
 * files it imports from the pushed commit, strips their types, and evaluates them in a Dynamic
 * Worker with no bindings, no environment and no network (`globalOutbound: null`), beside the
 * host's own copy of @effect-ci/ci and effect (plan-sdk.generated.ts, as the CLI's sdk-loader
 * resolves them). Project code never runs in the host Worker itself.
 *
 * What the project reads from its checkout as it plans (a CI.image's Dockerfile and the files it
 * copies) comes from the same commit, through the sandbox's own node:fs (plan-files.ts).
 *
 * Anything it can't load this way (an npm dependency, a non-literal dynamic import, a file over
 * the limits) is `refused` with the reason, and the host plans in a Container and says why.
 */
// sucrase, bundled into one ESM module by scripts/plan-sdk.mjs.
import { transform } from "./ts-strip.generated.js";
import { planSdkModules, planSdkSpecifiers, planSdkVersion } from "./plan-sdk.generated.ts";
import { contextSources } from "@effect-ci/ci/internal";
import type { CommitEntry } from "./plan-files.ts";
import type { EventSpec } from "./plan-runtime.ts";

export interface IsolatePlan {
  /** planScript's output: { plan: { plan }, targets }. */
  readonly planned: unknown;
  /** Every path the evaluation read, found or not: what a later commit must leave alone to reuse it. */
  readonly reads: ReadonlyArray<string>;
  /** Every folder it listed. */
  readonly dirs: ReadonlyArray<string>;
  /** The goals it planned: the run's, or an empty ci.ts's usual scripts. */
  readonly goals: ReadonlyArray<string>;
  /** Where the time went: reading and stripping the files, then loading and evaluating them. */
  readonly timings?: { readonly readMs: number; readonly evaluateMs: number };
}

/** Why the sandbox can't plan this project: shown in the run, which then plans in a Container. */
export interface PlanRefused { readonly refused: string }
class Refused extends Error {}

const limits = { files: 64, bytes: 1024 * 1024, readFiles: 512, readBytes: 8 * 1024 * 1024, rounds: 12 };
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
  if (/^(node:)?(fs|child_process)$/.test(specifier)) return "sdk/files.js";
  if (specifier === "effect") return "sdk/effect/index.js";
  // The SDK is `@effect-ci/ci` in this workspace and `effect-ci` on npm.
  const own = planSdkSpecifiers[specifier.replace(/^effect-ci(?=\/|$)/, "@effect-ci/ci")];
  if (own) return own;
  const match = /^effect\/([A-Za-z0-9]+)$/.exec(specifier);
  return match && planSdkModules[`sdk/effect/${match[1]}.js`] !== undefined ? `sdk/effect/${match[1]}.js` : undefined;
};
/** Node modules workerd has, and a plan can use. node:fs is the pushed commit's (plan-files.ts). */
const nodeModule = /^node:(assert|assert\/strict|buffer|crypto|events|module|os|path|path\/posix|process|querystring|stream|string_decoder|timers|timers\/promises|url|util|zlib)$/;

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

const mainModule = (project: string) => `import { WorkerEntrypoint } from "cloudflare:workers";
import { provide, takeNeeded, takeOutside } from "./sdk/files.js";
import { planProgram } from "./sdk/runtime.js";
// A plan is its result: what it prints would go to the host's own logs.
for (const method of ["debug", "error", "info", "log", "trace", "warn"]) console[method] = () => {};
export class Planner extends WorkerEntrypoint {
  async plan(goals, cwd, event, image, files) {
    process.cwd = () => cwd;
    // The variables a plan Container has (deploy-credentials.ts runEnvironment), all of them in the plan's key.
    process.env.EFFECT_CI_IMAGE = image;
    if (event) {
      process.env.EFFECT_CI_EVENT = event.name;
      if (event.ref) process.env.GITHUB_REF = event.ref;
      if (event.payload !== undefined) process.env.EFFECT_CI_EVENT_PAYLOAD = JSON.stringify(event.payload);
    }
    provide(cwd, files);
    try {
      ${project}
      const planned = await planProgram(project, goals, cwd, event);
      return { planned: JSON.stringify(planned), needed: takeNeeded(), outside: takeOutside() };
    } catch (error) { return { failed: String(error?.message ?? error), needed: takeNeeded(), outside: takeOutside() }; }
  }
}
`;
interface Answer { readonly planned?: string; readonly failed?: string; readonly needed: ReadonlyArray<string>; readonly outside: ReadonlyArray<string> }

/** A file the project names beside its workflow: read with the workflow, so planning it takes one evaluation. */
const urlLiteral = /new\s+URL\(\s*(["'`])(\.[^"'`$]+)\1\s*,\s*import\.meta\.url\s*\)/g;
/** Stands for a merge-queue candidate's own commit in the event a plan sees (plan-manifest.ts planEvent). */
export const candidate = "0".repeat(40);
const usualScripts = ["check", "lint", "test", "build"];

export const planInIsolate = async (options: {
  readonly loader: WorkerLoader;
  /** What the pushed commit has at a repository path. Throws for one it can't give (a symlink, over the limits). */
  readonly read: (path: string) => Promise<CommitEntry>;
  readonly workflowPath?: string;
  readonly goals: ReadonlyArray<string>;
  readonly cwd: string;
  /** The run's event: a CI.on workflow plans the handler for its tag. */
  readonly event?: EventSpec;
  /** The image the run is in (EFFECT_CI_IMAGE): a workflow that names another asks for it. */
  readonly image?: string;
}): Promise<IsolatePlan | PlanRefused> => {
  try { return await evaluate(options); }
  catch (error) { return { refused: error instanceof Error ? error.message : String(error) }; }
};

const evaluate = async (options: Parameters<typeof planInIsolate>[0]): Promise<IsolatePlan> => {
  const entry = options.workflowPath ?? ".agents/ci.ts";
  const image = options.image ?? "default";
  const started = Date.now();
  const files: Record<string, CommitEntry> = {};
  let readBytes = 0;
  const read = async (path: string): Promise<CommitEntry> => {
    if (files[path]) return files[path];
    if (Object.keys(files).length >= limits.readFiles) throw new Refused(`it reads more than ${limits.readFiles} files`);
    const found = await options.read(path);
    if ("file" in found && (readBytes += found.file.length) > limits.readBytes) throw new Refused(`it reads more than ${limits.readBytes / 1024 / 1024} MiB`);
    return files[path] = found;
  };
  const text = async (path: string, from?: string) => {
    const found = await read(path);
    if (!("file" in found)) throw new Refused(`${path} isn't a file in the commit${from ? ` (${from} imports it)` : ""}`);
    return new TextDecoder().decode(found.file);
  };

  const modules: Record<string, { js: string }> = {};
  const sdkRoots = new Set(["sdk/runtime.js", "sdk/files.js"]);
  let goals = options.goals;
  let project = `const project = await import("./project/${entry}");`;
  const beside = new Set<string>();
  if (!(await text(entry)).trim()) {
    // An empty marker: the project's package.json scripts (the CLI's inferJavaScriptProgram).
    const manifest = JSON.parse(await text("package.json")) as { scripts?: Record<string, string>; dependencies?: object; devDependencies?: object };
    if ("vite-plus" in { ...manifest.dependencies, ...manifest.devDependencies }) throw new Refused("its tasks come from vite.config.ts, which needs its dependencies installed");
    sdkRoots.add("sdk/ci/index.js");
    project = `const { fromPackageJson } = await import("./sdk/ci/index.js");
      const inferred = fromPackageJson(${JSON.stringify({ name: (manifest as { name?: string }).name, scripts: manifest.scripts })});
      const project = { ...inferred.steps, default: inferred.workflow };`;
    if (!goals.length) goals = usualScripts.filter(name => typeof manifest.scripts?.[name] === "string");
  } else {
    let bytes = 0;
    let pending: Array<readonly [string, string | undefined]> = [[entry, undefined]];
    while (pending.length) {
      const level = [...new Map(pending).entries()].filter(([path]) => !modules[`project/${path}`]);
      pending = [];
      // One level at a time, its files read together.
      await Promise.all(level.map(async ([path, from]) => {
        if (/\.json$/.test(path)) throw new Refused(`${from} imports ${path}, and the sandbox loads only JavaScript and TypeScript`);
        const source = await text(path, from);
        bytes += source.length;
        let code: string;
        try {
          code = /\.[mc]?tsx?$/.test(path)
            ? transform(source, { transforms: ["typescript"], disableESTransforms: true, keepUnusedImports: false }).code
            : source;
        } catch (error) { throw new Refused(`${path} doesn't parse: ${error instanceof Error ? error.message : String(error)}`); }
        const folder = path.split("/").slice(0, -1).join("/");
        for (const match of code.matchAll(urlLiteral)) { const target = normalize(`${folder}/${match[2]}`); if (target) beside.add(target); }
        code = code.replace(importPattern, (whole, prefix: string, quote: string, specifier: string) => {
          if (specifier.startsWith(".")) {
            const target = normalize(`${folder}/${specifier}`);
            if (!target) throw new Refused(`${path} imports ${specifier}, outside the repository`);
            pending.push([target, path]);
            return `${prefix}${quote}${relative(`project/${path}`, `project/${target}`)}${quote}`;
          }
          if (nodeModule.test(specifier)) return whole;
          const sdk = sdkModule(specifier);
          if (!sdk) throw new Refused(`${path} imports ${specifier}, which the sandbox doesn't have`);
          sdkRoots.add(sdk);
          return `${prefix}${quote}${relative(`project/${path}`, sdk)}${quote}`;
        });
        // A dynamic import of a computed specifier can't be resolved ahead of time.
        if (/\bimport\s*\(\s*[^"'\s)]/.test(code)) throw new Refused(`${path} has an import() whose module isn't a plain string`);
        // workerd's modules have no import.meta.url: it is the file's own place in the checkout, as in Node.
        const at = `${options.cwd}/${path}`;
        modules[`project/${path}`] = { js: `import.meta.url = ${JSON.stringify(new URL(`file://${at}`).href)}; import.meta.filename = ${JSON.stringify(at)}; ` +
          `import.meta.dirname = ${JSON.stringify(at.slice(0, at.lastIndexOf("/")))}; ${code}` };
      }));
      if (Object.keys(modules).length > limits.files) throw new Refused(`it imports more than ${limits.files} files`);
      if (bytes > limits.bytes) throw new Refused(`its files are over ${limits.bytes / 1024 / 1024} MiB`);
    }
    // An image is named after its Dockerfile and what it copies (packages/ci image-inputs.ts): read with it.
    await Promise.all([...beside].map(async path => {
      const found = await read(path);
      if (!("file" in found) || !/dockerfile/i.test(path)) return;
      const folder = path.split("/").slice(0, -1);
      const context = [".dockerignore", ...contextSources(new TextDecoder().decode(found.file)).filter(source => !/[*?[]/.test(source))];
      await Promise.all(context.map(async source => { const target = normalize([...folder, source].join("/")); if (target !== undefined) await read(target); }));
    }));
  }
  const readMs = Date.now() - started;
  const sources = { "main.js": { js: mainModule(project) }, ...modules };
  for (let round = 1; round <= limits.rounds; round++) {
    // A fresh isolate for each set of files: a module that read one at its top level reads it again.
    const id = `plan-${planSdkVersion}-${await digest(JSON.stringify([sources, image, options.event ?? null, await Promise.all(Object.entries(files).map(async ([path, found]) =>
      [path, "file" in found ? await digest(found.file) : found]))]))}`;
    const worker = options.loader.get(id, async () => ({
      compatibilityDate: "2026-10-07", compatibilityFlags: ["nodejs_compat"],
      mainModule: "main.js",
      modules: { ...Object.fromEntries(sdkClosure([...sdkRoots]).map(name => [name, { js: planSdkModules[name]! }])), ...sources },
      // Nothing to reach: no bindings, no environment, no outbound network.
      env: {}, globalOutbound: null,
      limits: { cpuMs: 2_000, subRequests: 0 },
    }));
    const planner = worker.getEntrypoint("Planner") as unknown as {
      plan(goals: ReadonlyArray<string>, cwd: string, event: EventSpec | undefined, image: string, files: Readonly<Record<string, CommitEntry>>): Promise<Answer> };
    const answer = await planner.plan([...goals], options.cwd, options.event, image, files);
    // It read something not sent: only a plan that saw all it asked for counts.
    const needed = answer.needed.filter(path => !files[path]);
    if (needed.length) { await Promise.all(needed.map(read)); continue; }
    if (answer.outside.length) throw new Refused(`it ${answer.outside[0]}`);
    if (answer.planned?.includes(candidate)) throw new Refused("its plan depends on the merge-queue candidate's own commit");
    if (answer.planned === undefined) throw new Refused(answer.failed ?? "it returned no plan");
    const paths = Object.keys(files);
    return { planned: JSON.parse(answer.planned), goals, reads: paths.filter(path => !("dir" in files[path]!)), dirs: paths.filter(path => "dir" in files[path]!),
      timings: { readMs, evaluateMs: Date.now() - started - readMs } };
  }
  throw new Refused(`it still asks for files after ${limits.rounds} tries`);
};

const digest = async (data: string | Uint8Array) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", typeof data === "string" ? new TextEncoder().encode(data) : data as Uint8Array<ArrayBuffer>))]
  .slice(0, 12).map(byte => byte.toString(16).padStart(2, "0")).join("");
