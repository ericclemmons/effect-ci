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
// sucrase and es-module-lexer, bundled into one ESM module by scripts/plan-sdk.mjs.
import { parse, transform } from "./ts-strip.generated.js";
import { planSdkModules, planSdkSpecifiers } from "./plan-sdk.generated.ts";
import { contextSources, scriptChains, setsShell, turboProject, type FailedCheck } from "@effect-ci/ci/internal";
import type { CommitEntry } from "./plan-files.ts";
import type { EventSpec } from "./plan-runtime.ts";

export interface IsolatePlan {
  /** planScript's output: { plan: { plan } }. */
  readonly planned: unknown;
  /** Every path the evaluation read, found or not: a Dockerfile among them. */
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
  if (/^(node:)?fs$/.test(specifier)) return "sdk/project-fs.js";
  if (/^(node:)?fs\/promises$/.test(specifier)) return "sdk/fs-promises.js";
  if (/^(node:)?path(\/posix)?$/.test(specifier)) return "sdk/path.js";
  if (/^(node:)?url$/.test(specifier)) return "sdk/url.js";
  if (/^(node:)?os$/.test(specifier)) return "sdk/os.js";
  if (/^(node:)?crypto$/.test(specifier)) return "sdk/crypto.js";
  if (/^(node:)?child_process$/.test(specifier)) return "sdk/commands.js";
  if (specifier === "effect") return "sdk/effect/index.js";
  // The SDK is `@effect-ci/ci` in this workspace and `effect-ci` on npm.
  const own = planSdkSpecifiers[specifier.replace(/^effect-ci(?=\/|$)/, "@effect-ci/ci")];
  if (own) return own;
  const match = /^effect\/([A-Za-z0-9]+)$/.exec(specifier);
  return match && planSdkModules[`sdk/effect/${match[1]}.js`] !== undefined ? `sdk/effect/${match[1]}.js` : undefined;
};
/** Node modules that answer the same in workerd as in a plan Container, or fail and are refused
 * (plan-machine.ts `viewOf`). node:fs is the pushed commit's
 * (plan-files.ts); one about the machine (node:module, node:net …) is refused. */
const nodeModule = /^node:(assert|assert\/strict|buffer|events|querystring|string_decoder|timers|timers\/promises|util)$/;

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
import { provide, takeNeeded, takeRefusals } from "./sdk/files.js";
import { enter, evaluate } from "./sdk/machine.js";
import { planProgram } from "./sdk/runtime.js";
// A plan is its result: what it prints would go to the host's own logs.
for (const method of ["debug", "error", "info", "log", "trace", "warn"]) console[method] = () => {};
export class Planner extends WorkerEntrypoint {
  async plan(goals, cwd, event, image, files, failed, name) {
    provide(cwd, files);
    // What started the run is hidden from ci.ts, as the CLI hides it: planProgram gets it instead.
    enter(cwd, { EFFECT_CI_IMAGE: image });
    let answer;
    try {
      ${project}
      answer = { planned: JSON.stringify(await planProgram(project, goals, cwd, event, failed, name)) };
    } catch (error) { answer = { failed: String(error?.message ?? error) }; }
    return { ...answer, needed: takeNeeded(), refusals: takeRefusals() };
  }
}
`;
interface Answer { readonly planned?: string; readonly failed?: string; readonly needed: ReadonlyArray<string>; readonly refusals: ReadonlyArray<string> }

/** A file the project names beside its workflow: read with the workflow, so planning it takes one evaluation. */
const urlLiteral = /new\s+URL\(\s*(["'`])(\.[^"'`$]+)\1\s*,\s*import\.meta\.url\s*\)/g;
/**
 * `code` as a function of its exports and imports (plan-machine.ts `evaluate`), so it runs in the
 * request and never at a Worker module's top level. Every import is parsed and renamed by `resolve`:
 * one this missed would reach workerd's own modules, which know nothing of the commit.
 */
const asFunction = (path: string, code: string, resolve: (specifier: string) => string): string => {
  const failed = (error: unknown) => new Refused(`${path} doesn't parse: ${error instanceof Error ? error.message : String(error)}`);
  let imports: ReturnType<typeof parse>[0], exported: ReturnType<typeof parse>[1];
  try { [imports, exported] = parse(code, path); } catch (error) { throw failed(error); }
  if (/\btypeof\s+(require|module|exports)\b/.test(code)) throw new Refused(`${path} asks whether it is CommonJS`);
  const names: Record<string, string> = {}, first: Array<string> = [];
  const edits: Array<{ readonly start: number; readonly end: number; readonly text: string }> = [];
  for (const found of imports) {
    // The lexer calls an import.meta among a call's arguments dynamic, with no import start.
    if (found.type === "import-meta" || (found.type === "dynamic" && found.dynamicStart < 0)) continue;
    // A computed specifier can't be resolved ahead of time.
    if (found.specifier === undefined || (found.type === "dynamic" && found.glob) || found.phase) throw new Refused(`${path} has an import() whose module isn't a plain string`);
    names[found.specifier] = resolve(found.specifier);
    if (found.type !== "dynamic") { if (!first.includes(found.specifier)) first.push(found.specifier); continue; }
    edits.push({ start: found.importStart, end: found.importEnd, text: `__effectCiImport(${JSON.stringify(found.specifier)})` });
  }
  // sucrase writes `export const { a } = b` as `({ a: … } = b)`, which would call what the line before it ends with.
  for (const start of new Set(exported.flatMap(found => "exportStart" in found ? [found.exportStart] : []))) edits.push({ start, end: start, text: ";" });
  let out = "", at = 0;
  for (const edit of edits.sort((a, b) => a.start - b.start)) { out += code.slice(at, edit.start) + edit.text; at = edit.end; }
  let body: string;
  try { body = transform(out + code.slice(at), { transforms: ["imports"], disableESTransforms: true, keepUnusedImports: true, preserveDynamicImport: true }).code; }
  catch (error) { throw failed(error); }
  return `export const imports = ${JSON.stringify(first)}, names = ${JSON.stringify(names)}, exported = ${JSON.stringify(exported.flatMap(found => "name" in found && typeof found.name === "string" ? [found.name] : []))}; export const run = async function (exports, require, __effectCiImport) { ${body}\n};`;
};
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
  /** The run's checks that failed, for what comes next. */
  readonly failed?: ReadonlyArray<FailedCheck>;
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

  // These change a file as Git checks it out, and the sandbox reads the commit's own.
  const attributes = await read(".gitattributes");
  if ("file" in attributes && /^[^#\n]*\s(eol=crlf|ident|working-tree-encoding=\S+)(\s|$)/m.test(new TextDecoder().decode(attributes.file)))
    throw new Refused(".gitattributes changes files as they are checked out (eol=crlf, ident or working-tree-encoding)");
  const modules: Record<string, { js: string }> = {};
  const sdkRoots = new Set(["sdk/runtime.js", "sdk/files.js", "sdk/machine.js"]);
  const nodeModules = new Set<string>();
  let goals = options.goals;
  let project: string | undefined;
  const beside = new Set<string>();
  if ((entry === ".agents/ci.ts" && "absent" in await read(entry)) || !(await text(entry)).trim()) {
    // No workflow, or an empty marker: the project's package.json scripts (the CLI's inferJavaScriptProgram).
    for (const other of ["mts", "js", "mjs"]) if (!("absent" in await read(`.agents/ci.${other}`))) throw new Refused(`its workflow is .agents/ci.${other}`);
    const manifest = JSON.parse(await text("package.json")) as { scripts?: Record<string, string>; workspaces?: unknown; dependencies?: object; devDependencies?: object };
    const settings = await Promise.all([".npmrc", "pnpm-workspace.yaml", "turbo.json", "turbo.jsonc"].map(read));
    const [, pnpm, config, jsonc] = settings.map(found => "file" in found ? new TextDecoder().decode(found.file) : undefined);
    // Its tasks are known only once it is installed: here all of them are one check.
    const turbo = turboProject(manifest, config ?? jsonc, pnpm), scripts = Object.fromEntries(Object.entries(manifest.scripts ?? {}).filter(([name]) => !Object.hasOwn(turbo, name)));
    sdkRoots.add("sdk/ci/index.js");
    if (!goals.length) goals = usualScripts.filter(name => typeof manifest.scripts?.[name] === "string" || Object.hasOwn(turbo, name));
    // A script's step is the same whatever vite.config.ts says; only a Vite+ task needs the config loaded.
    // A check whose command loads it fails there when it crashes, with that command's own error.
    if ("vite-plus" in { ...manifest.dependencies, ...manifest.devDependencies } && !(goals.length && goals.every(name => typeof manifest.scripts?.[name] === "string" || Object.hasOwn(turbo, name))))
      throw new Refused("it asks for a Vite+ task, and vite.config.ts says which exist once its dependencies are installed");
    const names = [...new Set([...Object.keys(manifest.scripts ?? {}), ...Object.keys(turbo)])], asked = goals.length ? goals : names;
    const chains = settings.slice(0, 2).some(found => !("absent" in found) && (!("file" in found) || setsShell(new TextDecoder().decode(found.file)))) ? undefined
      : scriptChains(scripts, {}, asked);
    project = `const { fromPackageJson } = await import("./sdk/ci/index.js");
      const inferred = fromPackageJson(${JSON.stringify({ name: (manifest as { name?: string }).name, scripts: manifest.scripts })}, ${JSON.stringify({ chains, ...(Object.keys(turbo).length ? { turbo: { goals: turbo, asked, whole: true } } : {}) })});
      const project = { ...inferred.steps, default: inferred.workflow };`;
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
        // An import whose names aren't used still loads its module, as Node's type stripping has it.
        try {
          code = /\.[mc]?tsx?$/.test(path)
            ? transform(source, { transforms: ["typescript"], disableESTransforms: true, keepUnusedImports: true }).code
            : source;
        } catch (error) { throw new Refused(`${path} doesn't parse: ${error instanceof Error ? error.message : String(error)}`); }
        const folder = path.split("/").slice(0, -1).join("/");
        for (const match of code.matchAll(urlLiteral)) { const target = normalize(`${folder}/${match[2]}`); if (target) beside.add(target); }
        code = asFunction(path, code, specifier => {
          if (specifier.startsWith(".")) {
            const target = normalize(`${folder}/${specifier}`);
            if (!target) throw new Refused(`${path} imports ${specifier}, outside the repository`);
            pending.push([target, path]);
            return `project/${target}`;
          }
          if (nodeModule.test(specifier)) { nodeModules.add(specifier); return specifier; }
          const sdk = sdkModule(specifier);
          if (!sdk) throw new Refused(`${path} imports ${specifier}, which the sandbox doesn't have`);
          sdkRoots.add(sdk);
          return sdk;
        });
        // workerd's modules have no import.meta.url: it is the file's own place in the checkout, as in Node.
        const at = `${options.cwd}/${path}`;
        modules[`project/${path}`] = { js: `import { refuse as __effectCiRefuse } from "/sdk/files.js"; import.meta.url = ${JSON.stringify(new URL(`file://${at}`).href)}; import.meta.filename = ${JSON.stringify(at)}; ` +
          `import.meta.dirname = ${JSON.stringify(at.slice(0, at.lastIndexOf("/")))}; import.meta.main = false; import.meta.resolve = name => __effectCiRefuse("resolves " + name + " with import.meta.resolve"); ${code}` };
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
  project ??= `const [modules, provided] = await Promise.all([[${Object.keys(modules).map(name => JSON.stringify(name)).join(", ")}], ` +
    `[${[...sdkRoots, ...nodeModules].map(name => JSON.stringify(name)).join(", ")}]].map(async names => Object.fromEntries(await Promise.all(names.map(async name => ` +
    `[name, await import(name.startsWith("node:") ? name : "./" + name)])))));
      const project = await evaluate(modules, provided, ${JSON.stringify(`project/${entry}`)});`;
  // The CLI's projectName: a CI.on workflow has no name, and an approval in its body is named by it.
  let name = options.cwd.split("/").pop() || "ci";
  const packaged = await read("package.json");
  if ("file" in packaged) try {
    const own = (JSON.parse(new TextDecoder().decode(packaged.file)) as { name?: unknown }).name;
    if (typeof own === "string" && own) name = own.replace(/^@[^/]+\//, "");
  } catch { /* As the CLI: the directory names it. */ }
  const readMs = Date.now() - started;
  const sources = { "main.js": { js: mainModule(project) }, ...modules };
  for (let round = 1; round <= limits.rounds; round++) {
    // A fresh isolate for each evaluation, never one that planned before: a module's top level runs once
    // per isolate, so a second plan there would miss what it read, and what it was refused.
    const worker = options.loader.load({
      compatibilityDate: "2026-10-07", compatibilityFlags: ["nodejs_compat"],
      mainModule: "main.js",
      modules: { ...Object.fromEntries(sdkClosure([...sdkRoots]).map(name => [name, { js: planSdkModules[name]! }])), ...sources },
      // Nothing to reach: no bindings, no environment, no outbound network.
      env: {}, globalOutbound: null,
      limits: { cpuMs: 2_000, subRequests: 0 },
    });
    const planner = worker.getEntrypoint("Planner") as unknown as {
      plan(goals: ReadonlyArray<string>, cwd: string, event: EventSpec | undefined, image: string, files: Readonly<Record<string, CommitEntry>>, failed: ReadonlyArray<FailedCheck>, name: string): Promise<Answer> };
    const answer = await planner.plan([...goals], options.cwd, options.event, image, files, options.failed ?? [], name);
    // It read something not sent: only a plan that saw all it asked for counts.
    const needed = answer.needed.filter(path => !files[path]);
    if (needed.length) { await Promise.all(needed.map(read)); continue; }
    if (answer.refusals.length) throw new Refused(`it ${answer.refusals[0]}`);
    if (answer.planned === undefined) throw new Refused(answer.failed ?? "it returned no plan");
    const paths = Object.keys(files);
    return { planned: JSON.parse(answer.planned), goals, reads: paths.filter(path => !("dir" in files[path]!)), dirs: paths.filter(path => "dir" in files[path]!),
      timings: { readMs, evaluateMs: Date.now() - started - readMs } };
  }
  throw new Refused(`it still asks for files after ${limits.rounds} tries`);
};
