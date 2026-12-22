/** A project's dependencies, installed once into an image of its own, so its checks install nothing.
 *
 * - The build sees only the files the key hashes: the lockfile, manifests, .npmrc, pnpm settings,
 *   patches, `file:` dependencies and workspace programs. A file missing from the key is missing from
 *   the build, never stale in the image. The project's own scripts never run in it.
 * - The host computes the key from the commit (Artifacts) before a run's Containers start.
 * - Only a commit the host landed on the default branch builds an image: install scripts run a
 *   branch's code. Any run of that repository with the same key starts in it.
 * - The build is a run of its own (`dependencies-<name>`): no push or landing waits for it.
 * - A run without an image, or whose image doesn't start, installs, and says why.
 * - The layer holds node_modules only: no source, no package store, no credentials. */
import type { IdentifiedImage } from "./host-images.ts";
import { MissingObject, readEntries, readObject } from "./read-object.ts";
import cli from "../../../packages/effect-ci/package.json" with { type: "json" };
import { hostImageName, packageCacheEnvironment } from "@effect-ci/ci/internal";
import { nodeFiles, projectNodeHome } from "@effect-ci/ci/project-node";
import { dependencyMarker, dependencyScripts, findProjectNode, installedNode, managedImage, needsInstall, standaloneSetup, systemRelease, useProjectNode } from "./standalone-program.ts";

/** What `cloudflare/debian-trixie` is built from (Dockerfile.workspace). */
export const dependencyBase = "node:24.20.0-trixie-slim@sha256:a747ad80c8a161b650d79a6da9c422005b91148b18b8d2c669eb5a0b7c07e600";

export type DependencyManager = "pnpm" | "npm";
/** `key` and the install that produces it, or why this commit's dependencies aren't put in an image. */
export interface Dependencies {
  readonly key: string;
  readonly manager: DependencyManager;
  readonly lockfile: string;
  /** The project's own install scripts, in order: what a check runs instead of an install. */
  readonly scripts: ReadonlyArray<{ readonly directory: string; readonly script: string }>;
  /** All the image's install can read: files and directories of the commit, each hashed in the key. */
  readonly inputs: ReadonlyArray<string>;
  /** Each file `key` is made from, with a hash of what counts of it, to name the one that changed. */
  readonly made: Readonly<Record<string, string>>;
  /** Programs of workspace packages that aren't in the commit: no image links them (see projectScripts). */
  readonly builtPrograms: ReadonlyArray<string>;
  /** Has a `file:` directory: every pnpm install copies those again (see projectScripts). */
  readonly copies: boolean;
  /** The CLI the image is built with. Not in the key: it changes no install. */
  readonly cliVersion: string;
  /** The project's CI.image they are installed on; the host's own image otherwise. */
  readonly base?: IdentifiedImage;
}
export type DependencyKey = Dependencies | { readonly reason: string };

/** The parts of an Artifacts repository the key reads. */
export interface DependencySource {
  readonly readCommit: (revision: string) => Promise<{ readonly treeHash: string } | null>;
  readonly readTree: (hash: string) => Promise<ReadonlyArray<{ readonly name: string; readonly type: string; readonly hash: string }> | null>;
  readonly readBlob: (hash: string) => Promise<{ readonly arrayBuffer: () => Promise<ArrayBuffer> } | null>;
}

/** The Git objects a repository's last key was made from, by hash: what a hash names never changes. */
export interface DependencyObjects {
  readonly trees: Readonly<Record<string, ReadonlyArray<{ readonly name: string; readonly type: string; readonly hash: string }>>>;
  readonly blobs: Readonly<Record<string, string>>;
}
/** A stored value's limit is 2 MB. */
const maximumObjects = 1_800_000;

/** `source`, read only for what `known` lacks: most commits change few of the files a key is made from (a workspace of
 * 84 packages took 180 reads, 5 s, on every run). `objects`: what this key used, to know the next time, or undefined
 * when there is nothing new or it is too large to keep. */
export const rememberedSource = (source: DependencySource, known: DependencyObjects = { trees: {}, blobs: {} }) => {
  const trees = new Map<string, DependencyObjects["trees"][string]>(), blobs = new Map<string, string>();
  let root: string | undefined, reads = 0, fresh = false;
  const remembered: DependencySource = {
    readCommit: async revision => { reads++; const commit = await source.readCommit(revision); root = commit?.treeHash; return commit; },
    readTree: async hash => {
      let entries = Object.hasOwn(known.trees, hash) ? known.trees[hash] : undefined;
      if (!entries) {
        reads++;
        entries = (await source.readTree(hash))?.map(({ name, type, hash }) => ({ name, type, hash }));
        if (!entries) return null;
        // Every commit has a root tree of its own.
        if (hash !== root) fresh = true;
      }
      if (hash !== root) trees.set(hash, entries);
      return entries;
    },
    readBlob: async hash => {
      let text = Object.hasOwn(known.blobs, hash) ? known.blobs[hash] : undefined;
      if (text === undefined) {
        reads++;
        const blob = await source.readBlob(hash);
        if (!blob) return null;
        text = new TextDecoder().decode(await blob.arrayBuffer());
        fresh = true;
      }
      blobs.set(hash, text);
      return { arrayBuffer: async () => new TextEncoder().encode(text).buffer as ArrayBuffer };
    },
  };
  return { source: remembered, reads: () => reads, objects: (): string | undefined => {
    if (!fresh) return undefined;
    const objects = JSON.stringify({ trees: Object.fromEntries(trees), blobs: Object.fromEntries(blobs) } satisfies DependencyObjects);
    return new TextEncoder().encode(objects).length > maximumObjects ? undefined : objects;
  } };
};

const hex = async (value: string) => Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value))),
  byte => byte.toString(16).padStart(2, "0")).join("");

/** The project's own scripts each package manager's install runs, in order. No image holds their result, so
 * a check whose dependencies came from an image runs them itself, on its own checkout. */
export const installScripts: Readonly<Record<DependencyManager, ReadonlyArray<string>>> = {
  pnpm: ["preinstall", "install", "postinstall", "preprepare", "prepare", "postprepare"],
  npm: ["preinstall", "install", "postinstall", "prepublish", "preprepare", "prepare", "postprepare"],
};
/** Run once, from the root, before the others (pnpm) or after the dependencies changed (npm). */
const rootScript: Readonly<Record<DependencyManager, string>> = { pnpm: "pnpm:devPreinstall", npm: "dependencies" };

/** A manifest without what no install in an image reads: its version (pnpm; releases bump it), docs and scripts.
 * A field not known to be harmless stays in the key. */
export const installManifest = (text: string, manager: DependencyManager): unknown => {
  const { version, description: _description, scripts: _scripts, ...rest } = JSON.parse(text) as Record<string, unknown>;
  // npm links a workspace package only where its version is the one another asks for.
  return manager === "npm" ? { ...rest, version } : rest;
};

/** The workspace's project directories, as its lockfile lists them. */
export const lockedProjects = (manager: DependencyManager, lockfile: string): ReadonlyArray<string> => {
  if (manager === "npm") return Object.keys((JSON.parse(lockfile) as { packages?: Record<string, unknown> }).packages ?? {})
    .filter(path => !path.split("/").includes("node_modules")).map(path => path || ".");
  // pnpm 11+ writes two YAML documents: its own version's, then the workspace's.
  const importers = [...lockfile.replace(/\r\n/g, "\n").matchAll(/^importers:\n((?:[ \t].*\n|\n)*)/gm)].map(match => match[1]!).join("");
  return [...new Set([...importers.matchAll(/^ {2}(?! )(.+?):(?: \{\})?$/gm)].map(match => match[1]!.replace(/^(['"])(.*)\1$/, "$2")))];
};

/** pnpm's `link:` to a folder that is no workspace project: an install links its programs, and the build doesn't get it. */
export const linkedFolder = (lockfile: string, projects: ReadonlyArray<string>): string | undefined => {
  let importer: string | undefined;
  for (const line of lockfile.replace(/\r\n/g, "\n").split("\n")) {
    if (/^\S/.test(line)) importer = line === "importers:" ? "" : undefined;
    else if (importer === undefined) continue;
    else if (/^ {2}\S/.test(line)) importer = line.trim().replace(/:(?: \{\})?$/, "").replace(/^(['"])(.*)\1$/, "$2");
    const target = importer === undefined ? undefined : /^\s+version: (['"]?)link:(.+)\1$/.exec(line)?.[2];
    if (target !== undefined && !projects.includes(normalize(`${importer}/${target}`) || ".")) return target;
  }
  return undefined;
};

interface Manifest { readonly name?: unknown; readonly scripts?: Record<string, unknown>; readonly dependencies?: object; readonly devDependencies?: object;
  readonly optionalDependencies?: object; readonly bin?: string | Record<string, unknown>; readonly directories?: { readonly bin?: unknown } }

/** Every install script of the workspace's projects, in the order the package manager runs them: a project
 * after the ones it depends on, the root last. npm runs each script for every project before the next one. */
export const orderedScripts = (manager: DependencyManager, projects: ReadonlyArray<{ readonly path: string; readonly manifest: unknown }>): Dependencies["scripts"] => {
  const named = new Map(projects.map(project => [(project.manifest as Manifest | null)?.name, project] as const));
  const ordered = new Set<typeof projects[number]>();
  const visiting = new Set<typeof projects[number]>();
  const visit = (project: typeof projects[number]) => {
    if (ordered.has(project) || visiting.has(project)) return;
    visiting.add(project);
    const { dependencies, devDependencies, optionalDependencies } = (project.manifest ?? {}) as Manifest;
    for (const name of Object.keys({ ...dependencies, ...devDependencies, ...optionalDependencies }).sort()) {
      const dependency = named.get(name);
      if (dependency) visit(dependency);
    }
    ordered.add(project);
  };
  for (const project of projects) if (project.path !== ".") visit(project);
  for (const project of projects) visit(project);
  const has = (manifest: unknown, script: string) => typeof (manifest as Manifest | null)?.scripts?.[script] === "string";
  const root = projects.find(({ path, manifest }) => path === "." && has(manifest, rootScript[manager]));
  const first = root ? [{ directory: ".", script: rootScript[manager] }] : [];
  if (manager === "pnpm") return [...first, ...[...ordered].flatMap(({ path, manifest }) =>
    installScripts.pnpm.filter(script => has(manifest, script)).map(script => ({ directory: path, script })))];
  const of = (directories: ReadonlyArray<typeof projects[number]>, scripts: ReadonlyArray<string>) => scripts.flatMap(script =>
    directories.filter(({ manifest }) => has(manifest, script)).map(({ path }) => ({ directory: path, script })));
  return [...of([...ordered].filter(({ path }) => path !== "."), ["preinstall", "prepare", "install", "postinstall"]), ...first,
    ...of([...ordered].filter(({ path }) => path === "."), installScripts.npm)];
};

/** The commit's own files an install copies dependencies from: `file:` directories and tarballs. */
export const localDependencies = (manager: DependencyManager, lockfile: string): { readonly directories: ReadonlyArray<string>; readonly tarballs: ReadonlyArray<string> } | undefined => {
  const directories = new Set<string>(), tarballs = new Set<string>();
  const clean = (path: string) => path.trim().replace(/^(['"])(.*)\1$/, "$2").replace(/^file:/, "").replace(/^\.\//, "");
  if (manager === "npm") {
    for (const { resolved, link } of Object.values((JSON.parse(lockfile) as { packages?: Record<string, { resolved?: unknown; link?: unknown }> }).packages ?? {}))
      if (typeof resolved === "string" && resolved.startsWith("file:") && !link) (/\.(?:tgz|tar\.gz|tar)$/.test(resolved) ? tarballs : directories).add(clean(resolved));
  } else {
    for (const [, resolution] of lockfile.matchAll(/^\s+resolution: \{(.*)\}\s*$/gm)) {
      const directory = /(?:^|, )directory: ([^,]+)/.exec(resolution!), tarball = /(?:^|, )tarball: (['"]?file:[^,]+)/.exec(resolution!);
      if (directory) directories.add(clean(directory[1]!));
      if (tarball) tarballs.add(clean(tarball[1]!));
    }
    // Written in some way this doesn't read: say so rather than miss one.
    if ((lockfile.match(/type: directory/g) ?? []).length > (lockfile.match(/^\s+resolution: \{.*type: directory.*\}\s*$/gm) ?? []).length) return undefined;
  }
  return { directories: [...directories].sort(), tarballs: [...tarballs].sort() };
};

/** Dependencies whose install scripts read nothing of the project but its root package.json, as read in their
 * published source (2026-12). Any other may read a file the image build isn't given, like Puppeteer's config. */
const knownInstallScripts = new Set(["esbuild", "workerd", "@swc/core", "sharp", "unrs-resolver", "@parcel/watcher", "msgpackr-extract",
  "bufferutil", "utf-8-validate", "protobufjs", "core-js", "core-js-pure", "fsevents"]);

/** nx's script, the same in every version from 21.3.8 to 24.1.1: with an nx.json that names Nx Cloud it downloads the
 * cloud client into nx's cache, which nx does again on first use. Older ones run the project's own nx plugins; newer
 * ones aren't read yet. */
const knownNx = (version: unknown) => {
  const parts = /^(\d+)\.(\d+)\.(\d+)$/.exec(String(version))?.slice(1).map(Number);
  if (!parts) return false;
  const at = parts[0]! * 1e6 + parts[1]! * 1e3 + parts[2]!;
  return at >= 21_003_008 && at <= 24_001_001;
};

/** Why an install may run a dependency's script that isn't known: npm's lockfile lists the packages with one;
 * pnpm runs those its settings allow. `settings` is pnpm-workspace.yaml, `npmrcs` every .npmrc. */
export const unknownInstallScript = (manager: DependencyManager, lockfile: string, settings: string, npmrcs: ReadonlyArray<string>, root: string): string | undefined => {
  const unknown = (name: string, versions: ReadonlyArray<unknown>) => knownInstallScripts.has(name) || name === "nx" && versions.every(knownNx) ? undefined : `${name}'s install script may read the project's own files`;
  if (manager === "npm") {
    const packages = Object.entries((JSON.parse(lockfile) as { packages?: Record<string, { name?: unknown; version?: unknown; hasInstallScript?: unknown }> }).packages ?? {});
    // The project's own packages have no node_modules in their path, and neither do `file:` directories: projectScripts runs the former's.
    return packages.filter(([path, { hasInstallScript }]) => hasInstallScript && path.includes("node_modules/"))
      .map(([path, { name, version }]) => unknown(typeof name === "string" ? name : path.slice(path.lastIndexOf("node_modules/") + "node_modules/".length), [version])).find(Boolean);
  }
  const manifest = JSON.parse(root) as { packageManager?: unknown; devEngines?: { packageManager?: unknown }; pnpm?: { onlyBuiltDependencies?: unknown; allowBuilds?: unknown } };
  const pinned = manifest.packageManager ?? manifest.devEngines?.packageManager;
  if (pinned !== undefined && !(Number(/\d+/.exec(typeof pinned === "string" ? pinned : String((pinned as { version?: unknown }).version))?.[0]) >= 10))
    return "pnpm before version 10 runs every dependency's install script";
  const lines = settings.replace(/\r\n/g, "\n").split("\n").filter(line => !/^\s*(?:#|$)/.test(line));
  const allowed: string[] = [], rest: string[] = [];
  let block = "";
  for (const line of lines) {
    if (/^\S/.test(line) && !(block === "onlyBuiltDependencies" && line.startsWith("- "))) block = /^(allowBuilds|onlyBuiltDependencies):\s*(?:#.*)?$/.exec(line)?.[1] ?? "";
    else if (block) {
      const [, , name, value] = (block === "allowBuilds" ? /^\s+(["']?)([^"'\s]+)\1:\s+(true|false)\s*(?:#.*)?$/ : /^\s*-\s+(["']?)([^"'\s]+)\1\s*(?:#.*)?$/).exec(line) ?? [];
      if (!name) return "its list of allowed install scripts isn't readable";
      if (value !== "false") allowed.push(name);
      continue;
    }
    if (!block) rest.push(line);
  }
  const { onlyBuiltDependencies = [], allowBuilds = {}, ...others } = manifest.pnpm ?? {};
  // Any other way to allow one: all of them, a list in a file or on one line, or a plugin that changes the settings.
  if (/(?:allow-?all|only-?built|never-?built|allow)-?(?:builds|dependencies)|config-?dependencies/i.test([...rest, ...npmrcs, JSON.stringify(others)].join("\n"))
    || !Array.isArray(onlyBuiltDependencies)) return "its settings allow install scripts in a way this host doesn't read";
  allowed.push(...onlyBuiltDependencies.map(String), ...Object.entries(allowBuilds as object).filter(([, value]) => value !== false).map(([name]) => name));
  const nx = [...lockfile.matchAll(/^ {2}['"]?nx@([^:('"\s]+)/gm)].map(match => match[1]);
  return allowed.map(name => unknown(name.replace(/(?<=.)@[\d.]+$/, ""), nx)).find(Boolean);
};

const normalize = (path: string) => {
  const parts: string[] = [];
  for (const part of path.split("/")) if (part === ".." && parts.length && parts.at(-1) !== "..") parts.pop(); else if (part && part !== ".") parts.push(part);
  return parts.join("/");
};

/** An .npmrc that logs in, or reads a variable: its install needs a credential no image build gets. */
const npmrcCredential = /_auth|_password|username|\$\{|:\/\/[^/\s]*@/i;

/** The key of `revision`'s dependencies, for a project at the repository's root. */
export const dependencyKey = async (source: DependencySource, revision: string, cliVersion: string, base?: IdentifiedImage): Promise<DependencyKey> => {
  const commit = await source.readCommit(revision);
  if (!commit) return { reason: "the commit isn't readable yet" };
  try { return await keyOf(source, commit.treeHash, cliVersion, base); }
  // Taken for absent, a folder or a setting would key an image this commit's install doesn't match.
  catch (error) { if (error instanceof MissingObject) return { reason: `the host couldn't read ${error.what}` }; throw error; }
};

/** The folders a workspace's packages may be in, as its settings name them; all of them when that isn't readable. */
export const workspacePatterns = (manager: DependencyManager, settings: string, root: string): ReadonlyArray<string> => {
  const usable = (patterns: ReadonlyArray<unknown>) => patterns.map(String).filter(pattern => !pattern.startsWith("!")).map(normalize);
  if (manager === "npm") {
    const { workspaces } = JSON.parse(root) as { workspaces?: ReadonlyArray<unknown> | { packages?: ReadonlyArray<unknown> } };
    const listed = Array.isArray(workspaces) ? workspaces : (workspaces as { packages?: ReadonlyArray<unknown> } | undefined)?.packages;
    return Array.isArray(listed) ? usable(listed) : workspaces ? ["**"] : [];
  }
  const lines = settings.replace(/\r\n/g, "\n").split("\n").map(line => line.replace(/(?:^|\s)#.*$/, "")).filter(line => line.trim());
  const start = lines.findIndex(line => /^(["']?)packages\1\s*:/.test(line));
  if (start < 0) return /["']?packages["']?\s*:/.test(settings) ? ["**"] : [];
  const rest = lines[start]!.slice(lines[start]!.indexOf(":") + 1).trim();
  const end = lines.findIndex((line, index) => index > start && !/^(?:\s|-)/.test(line));
  const items = rest ? /^\[(.*)\]$/.exec(rest)?.[1]?.split(",") : lines.slice(start + 1, end < 0 ? undefined : end).map(line => /^\s*-\s+(.*)$/.exec(line)?.[1]);
  const patterns = items?.map(item => /^(["']?)([^"'\s,[\]{}&*!|>][^"',[\]{}]*|[^"',[\]{}]+)\1$/.exec(item?.trim() ?? "")?.[2]);
  return patterns?.length && patterns.every(pattern => pattern !== undefined) ? usable(patterns) : ["**"];
};

/** Whether a package below `folder`, or in it, may match one of `patterns`. */
const mayHold = (patterns: ReadonlyArray<string>, folder: string) => patterns.some(pattern => {
  const wanted = pattern.split("/");
  for (const [index, name] of folder.split("/").entries()) {
    if (wanted[index] === undefined) return false;
    // More than a plain `*` isn't read here: it may match.
    if (/[*?[\]{}()!+@|\\]/.test(wanted[index]!)) { if (wanted[index]!.includes("**")) return true; continue; }
    if (wanted[index] !== name) return false;
  }
  return true;
});

/** Every manifest where the workspace looks for packages that is none of `projects`', by path and content. */
const unlistedManifests = async (patterns: ReadonlyArray<string>, tree: (hash: string) => Promise<ReadonlyArray<{ readonly name: string; readonly type: string; readonly hash: string }>>,
  hash: string, projects: ReadonlySet<string>, path = ""): Promise<ReadonlyArray<string>> =>
  (await Promise.all((await tree(hash)).map(async entry => {
    const at = `${path}${entry.name}`;
    if (entry.type === "tree") return entry.name === "node_modules" || !mayHold(patterns, at) ? [] : unlistedManifests(patterns, tree, entry.hash, projects, `${at}/`);
    return /^package\.(?:json5?|yaml)$/.test(entry.name) && !(entry.name === "package.json" && projects.has(path.slice(0, -1) || ".")) ? [`${at} ${entry.hash}`] : [];
  }))).flat().sort();

const keyOf = async (source: DependencySource, rootTree: string, cliVersion: string, base?: IdentifiedImage): Promise<DependencyKey> => {
  const trees = new Map<string, Promise<ReadonlyArray<{ readonly name: string; readonly type: string; readonly hash: string }>>>();
  const tree = (hash: string) => {
    let entries = trees.get(hash);
    if (!entries) trees.set(hash, entries = readEntries("one of the commit's folders", hash, tree => source.readTree(tree)));
    return entries;
  };
  const find = async (path: string) => {
    let hash = rootTree;
    const parts = path.split("/").filter(part => part !== ".");
    for (const [index, name] of parts.entries()) {
      const entry = (await tree(hash)).find(item => item.name === name);
      if (!entry || index === parts.length - 1) return entry;
      if (entry.type !== "tree") return undefined;
      hash = entry.hash;
    }
    return undefined;
  };
  const read = async (path: string) => {
    const entry = await find(path);
    const blob = entry && entry.type !== "tree" ? await readObject(path, () => source.readBlob(entry.hash)) : undefined;
    return blob ? new TextDecoder().decode(await blob.arrayBuffer()) : undefined;
  };
  const root = await tree(rootTree);
  const has = (name: string) => root.some(entry => entry.name === name);
  if (!has("package.json")) return { reason: "no package.json at the repository's root" };
  for (const name of ["yarn.lock", "bun.lock", "bun.lockb"]) if (has(name)) return { reason: `${name.split(".")[0]} projects install in each check` };
  const lockfiles = ["pnpm-lock.yaml", "npm-shrinkwrap.json", "package-lock.json"].filter(has), lockfile = lockfiles[0];
  if (!lockfile) return { reason: "no lockfile" };
  if (lockfiles.length > 1) return { reason: `it has two lockfiles (${lockfiles.join(", ")})` };
  const manager = lockfile === "pnpm-lock.yaml" ? "pnpm" : "npm";
  const [locked, settings = ""] = await Promise.all([read(lockfile), read("pnpm-workspace.yaml")]);
  if (locked === undefined) return { reason: `${lockfile} isn't readable` };
  // npm 6 and older: it doesn't say which packages have an install script, or where the project's own are.
  if (manager === "npm" && !(JSON.parse(locked) as { packages?: unknown }).packages) return { reason: `${lockfile} is from npm 6 or older (lockfileVersion 1)` };
  const projects = [...new Set([".", ...lockedProjects(manager, locked)])].sort();
  if (projects.some(path => path.split("/").includes("..") || !/^[A-Za-z0-9_@+./ -]{1,300}$/.test(path)))
    return { reason: "a workspace project's directory is outside the repository or has an unusual name" };
  const texts = await Promise.all(projects.map(async path => {
    const [manifest, npmrc, gyp] = await Promise.all([read(`${path}/package.json`), read(`${path}/.npmrc`), find(`${path}/binding.gyp`)]);
    return { path, npmrc: npmrc ?? null, manifest: manifest ?? null, gyp: !!gyp };
  }));
  const named = JSON.parse(texts.find(({ path }) => path === ".")!.manifest ?? "{}") as { packageManager?: unknown; devEngines?: { packageManager?: { name?: unknown } } };
  const declared = typeof named.packageManager === "string" ? named.packageManager.split("@")[0] : named.devEngines?.packageManager?.name;
  if (declared !== undefined && declared !== manager) return { reason: `its package.json names ${String(declared)}, and its lockfile is ${lockfile}` };
  if (texts.some(({ npmrc }) => npmrc && npmrcCredential.test(npmrc))) return { reason: "its .npmrc needs a registry credential, which no image build gets" };
  if (texts.some(({ manifest }) => manifest === null)) return { reason: "a workspace project's package.json isn't readable (behind a symbolic link?)" };
  if (texts.some(({ gyp }) => gyp)) return { reason: "a workspace project compiles native code when it is installed" };
  // A pnpmfile is code that may read anything: nothing here can say what its install depends on.
  if (manager === "pnpm" && ([".pnpmfile.cjs", ".pnpmfile.mjs", ".pnpmfile.js"].some(has) || [settings, ...texts.map(({ npmrc }) => npmrc ?? "")].some(text => /pnpmfile/i.test(text))))
    return { reason: "its pnpmfile can change what an install does" };
  // Its install script reads the project's schema and writes its client into node_modules.
  // Only when it is installed: Better Auth and Drizzle name it as an optional peer, in every lockfile that has them.
  if ((manager === "pnpm" ? /^ {2}["']?\/?@prisma\/client[@/]/m : /"(?:[^"\n]*\/)?node_modules\/@prisma\/client"\s*:|"name"\s*:\s*"@prisma\/client"/).test(locked)) return { reason: "Prisma generates its client from the project's schema when it is installed" };
  // Settings that make an install write, or run, something an image doesn't hold. pnpm reads them from any of these.
  const options = [settings, ...texts.map(({ npmrc }) => npmrc ?? ""), JSON.stringify((JSON.parse(texts.find(({ path }) => path === ".")?.manifest ?? "{}") as { pnpm?: unknown }).pnpm ?? {})].join("\n");
  if (/ignore-?scripts/i.test(options)) return { reason: "its settings say which install scripts run (ignore-scripts)" };
  if (manager === "pnpm" && /shared-?workspace-?lockfile/i.test(options)) return { reason: "its packages may have a lockfile each (sharedWorkspaceLockfile)" };
  if (manager === "pnpm" && (/modules-?dir\b/i.test(options) || /node-?linker["']?\s*[:=]\s*["']?pnp\b/i.test(options)))
    return { reason: "its settings put dependencies outside node_modules" };
  const script = unknownInstallScript(manager, locked, settings, texts.map(({ npmrc }) => npmrc ?? ""), texts.find(({ path }) => path === ".")!.manifest!);
  if (script) return { reason: script };
  const link = manager === "pnpm" ? linkedFolder(locked, projects) : undefined;
  if (link !== undefined) return { reason: `it links a folder that is no workspace project (link:${link})` };
  const local = localDependencies(manager, locked);
  if (!local) return { reason: "a `file:` dependency in its lockfile isn't readable" };
  if (local.directories.some(path => projects.includes(path))) return { reason: "a workspace project is installed as a copy (injected)" };
  const manifests = texts.map(({ path, npmrc, manifest }) => ({ path, npmrc, manifest: manifest === null ? null : JSON.parse(manifest) as Manifest }));
  if (manifests.some(({ manifest }) => manifest?.directories?.bin)) return { reason: "a workspace project lists its programs with directories.bin" };
  // An install links a workspace package's programs, and reads how each one starts.
  const programs = [...new Set(manifests.flatMap(({ path, manifest }) => (typeof manifest?.bin === "string" ? [manifest.bin] : Object.values(manifest?.bin ?? {}))
    .filter((file): file is string => typeof file === "string").map(file => normalize(`${path}/${file}`))))].sort();
  const patches = [...`${settings}\n${texts.find(({ path }) => path === ".")?.manifest ?? ""}`.matchAll(/[\w@+./-]+\.(?:patch|diff)\b/g)].map(([path]) => normalize(path));
  const wanted = [...new Set(["pnpm-workspace.yaml", "patches", ...nodeFiles.filter(name => name !== "package.json"), ...patches, ...programs, ...local.directories, ...local.tarballs])].sort();
  if ([...wanted].some(path => path.split("/").includes("..") || !/^[A-Za-z0-9_@+./ -]{1,300}$/.test(path)))
    return { reason: "an install reads a file outside the repository or with an unusual name" };
  // By content hash: none is parsed here.
  const entries = new Map(await Promise.all(wanted.map(async path => [path, await find(path)] as const)));
  const files = wanted.map(path => [path, entries.get(path)?.hash ?? null] as const);
  const missing = new Set(files.filter(([, hash]) => hash === null).map(([path]) => path));
  if ([...local.directories, ...local.tarballs].some(path => missing.has(path))) return { reason: "a `file:` dependency isn't in the commit" };
  // The build gets the link, not the file it points at.
  const linked = async (hash: string): Promise<boolean> => {
    const items = await tree(hash);
    return items.some(item => item.type === "symlink") || (await Promise.all(items.filter(item => item.type === "tree").map(item => linked(item.hash)))).some(Boolean);
  };
  const settingsFiles = await Promise.all([lockfile, ...projects.flatMap(path => [`${path}/package.json`, `${path}/.npmrc`])].map(find));
  if ([...entries.values(), ...settingsFiles].some(entry => entry?.type === "symlink")
    || (await Promise.all(["patches", ...local.directories].map(path => entries.get(path)).map(entry => entry?.type === "tree" && linked(entry.hash)))).some(Boolean))
    return { reason: "a file its install reads is a symbolic link" };
  // npm makes a workspace program executable where it installs: the image's checkout, not the check's.
  if (manager === "npm" && programs.some(path => entries.get(path) && entries.get(path)!.type !== "exec"))
    return { reason: "a workspace program isn't committed as executable (git update-index --chmod=+x)" };
  // How a checkout writes what the build reads (line endings, filters): `.gitattributes` beside or above it.
  const directories = new Set([...projects.map(path => `${path}/package.json`), ...wanted].flatMap(path =>
    path.split("/").filter(part => part !== ".").map((_, index, parts) => parts.slice(0, index).join("/"))));
  const attributes = await Promise.all([...directories].sort().map(async path => [path, (await find(path ? `${path}/.gitattributes` : ".gitattributes"))?.hash ?? null] as const));
  // Its context is the whole repository: every commit would need an image of its own.
  if (base && !base.inputs && !base.path.includes("/")) return { reason: `its CI.image is built from the repository's root (${base.path})` };
  const keyed = texts.map(({ path, npmrc, manifest }) => ({ path, npmrc, manifest: manifest === null ? null : installManifest(manifest, manager) }));
  // One the lockfile doesn't list may be a new workspace package with the lockfile forgotten: a locked install then fails.
  const unlisted = await unlistedManifests(workspacePatterns(manager, settings, texts.find(({ path }) => path === ".")!.manifest!), tree, rootTree, new Set(projects));
  const scripts = orderedScripts(manager, manifests);
  const builtPrograms = programs.filter(path => missing.has(path));
  const short = async (value: unknown) => (await hex(JSON.stringify(value))).slice(0, 12);
  const made = Object.fromEntries([[lockfile, await short(locked)],
    ...(await Promise.all(keyed.flatMap(({ path, npmrc, manifest }) => [...(manifest === null ? [] : [[`${path}/package.json`, manifest] as const]), ...(npmrc === null ? [] : [[`${path}/.npmrc`, npmrc] as const])])
      .map(async ([path, value]) => [normalize(path), await short(value)] as const))),
    ...files.flatMap(([path, hash]) => hash === null ? [] : [[path, hash.slice(0, 12)] as const])]);
  // Not the base image's digest or the setup script: they build a new image (dependencyImageName), and make nothing run again.
  return { key: await hex(JSON.stringify(["v8", systemRelease, manager, lockfile, locked, keyed, unlisted, files, attributes.filter(([, hash]) => hash), base ? [base.path, base.name] : null, scripts, builtPrograms])),
    manager, lockfile, scripts, builtPrograms, made, copies: local.directories.length > 0, cliVersion, ...(base ? { base } : {}),
    inputs: [lockfile, ...texts.flatMap(({ path, npmrc, manifest }) => [...(manifest === null ? [] : [normalize(`${path}/package.json`)]), ...(npmrc === null ? [] : [normalize(`${path}/.npmrc`)])]),
      // A file inside a directory that is itself an input comes with it.
      ...wanted.filter(path => !missing.has(path) && !wanted.some(other => path.startsWith(`${other}/`)))] };
};

/** The image's name and registry tag, one per repository, key and set of CLI dependencies: repositories never share an image.
 * A release that changes only the CLI's own files builds none: a check swaps those in (standaloneSetup).
 * Never `image-…`: those are CI.image names. Long enough that no one can search for a commit whose image takes another repository's name. */
export const dependencyImageName = async (repo: string, { key, base }: Pick<Dependencies, "key" | "base">, cliDependencies: object = cli.dependencies,
  tools: ReadonlyArray<string> = [dependencyBase, standaloneSetup("any")]) =>
  hostImageName("dependencies", await hex(JSON.stringify(["dependencies", repo, key, cliDependencies, tools, ...(base ? [base.name, base.path] : [])])));

/** Where a repository's image is recorded: one for its default Containers, one for each CI.image
 * Dockerfile. A changed Dockerfile's image replaces the one before it. */
export const dependencySlot = (repo: string, base?: IdentifiedImage) => base ? `${repo}#${base.path}` : repo;

/** @effect-ci/cloudflare's bakedNodeModulesMarker: its checkout keeps this lockfile's node_modules. */
const nodeModulesMarker = "/workspace/.effect-ci-node-modules";
/** Cloudflare refuses a layer with over 100,000 hard links. */
const maximumHardLinks = 90_000;

const installs: Readonly<Record<DependencyManager, string>> = { pnpm: "pnpm install --frozen-lockfile", npm: "npm ci" };

/** What `dependencyScripts` holds: the project's own install scripts, run from its checkout. A program one
 * of them built isn't linked in the image: exit 75, and the check installs. */
export const projectScripts = ({ manager, scripts, builtPrograms, copies }: Pick<Dependencies, "manager" | "scripts" | "builtPrograms" | "copies">): string => ["set -e",
  // pnpm 11 runs a new checkout's scripts in the first `pnpm install`, though everything is there; pnpm 12 runs none.
  // After this one, a check's own runs none in either: what a script reads of Git's HEAD would count as the check's,
  // and no other commit could reuse its pass. Not with a `file:` directory: it would lose what its scripts built.
  ...(manager === "pnpm" && scripts.length && !copies ? [`${installs.pnpm} --ignore-scripts`] : []),
  // Each script alone: the list already has its pre and post scripts.
  ...scripts.map(({ directory, script }) => `(cd './${directory}' && ${manager === "pnpm" ? "pnpm --config.verify-deps-before-run=false --config.enable-pre-post-scripts=false" : "npm --ignore-scripts"} run '${script}')`),
  ...(scripts.length ? builtPrograms.map(path => `[ ! -e './${path}' ] || exit ${needsInstall}`) : [])].join("\n");

/** The image: the host's tools, then one layer with the commit's node_modules. The key's inputs, all
 * the build is given of the checkout (writtenBuildCommand), are mounted for that one command, never copied
 * into a layer. Copies of a package pnpm keeps for different peers stay hard-linked to one file. */
export const dependencyDockerfile = (options: Dependencies): string => {
  const install = installs[options.manager];
  return `FROM ${options.base ? `effect-ci/${options.base.image}
USER root` : dependencyBase}
RUN <<'DEPENDENCIES_SETUP'
[ -e /root/.npm ] || npm=/root/.npm
${standaloneSetup(options.cliVersion)}
rm -rf ${"${npm:-}"}
${options.cliVersion === "latest" ? "effect-ci --version >/dev/null" : `[ "$(effect-ci --version)" = '${options.cliVersion}' ]`} || { echo "effect-ci ${options.cliVersion} doesn't start in this image" >&2; exit 1; }
DEPENDENCIES_SETUP
RUN --mount=type=bind,source=.,target=/mnt/source <<'DEPENDENCIES_INSTALL'
set -eu
install -d -o node -g node /workspace /workspace/repository
cat > /workspace/.install.sh <<'DEPENDENCIES_NODE'
set -eu
export HOME=/home/node CI=true
# As in a check's own commands: pnpm removes and downloads again a node_modules made with another store.
export ${Object.entries(packageCacheEnvironment).map(([name, value]) => `${name}=${value}`).join(" ")}
cp -R /mnt/source/. /workspace/repository/
cd /workspace/repository
# The Node.js the project names, kept in the image.
${findProjectNode}; [ ! -f "$p" ] || node "$p" . . ${projectNodeHome}; ${useProjectNode}
node --version > ${installedNode}
# The project's own scripts run in each check, on its own checkout: not here.
node -e 'const fs = require("node:fs"); for (const path of ${JSON.stringify(options.inputs.filter(path => path === "package.json" || path.endsWith("/package.json")))}) {
  const { scripts, ...manifest } = JSON.parse(fs.readFileSync(path, "utf8")); fs.writeFileSync(path, JSON.stringify(manifest)) }'
# What the install adds outside node_modules goes; what the project's own image already had stays.
added=""
for path in /home/node/.npm /home/node/.cache/pnpm /home/node/.cache/node /home/node/.config/pnpm; do [ -e "$path" ] || added="$added $path"; done
${options.manager === "pnpm" ? 'store="$(pnpm store path)"; [ -e "$store" ] || added="$added $store"' : ""}
${install}
${options.manager === "pnpm" ? `# The copies of one file share it. Too many links for one layer: every copy its own file.
case "$added" in *"$store"*) rm -rf "$store";; esac
if [ "$(find . -type f -links +1 | wc -l)" -gt ${maximumHardLinks} ]; then
  # Not one the project committed, in a file: directory.
  find . -name node_modules -type d -prune ! -exec test -e /mnt/source/{} ';' -exec rm -rf {} +
  ${install} --package-import-method=copy
fi` : ""}
echo "${options.lockfile} $(sha256sum ${options.lockfile} | cut -c1-64)" > ${nodeModulesMarker}
cat > ${dependencyScripts} <<'DEPENDENCIES_SCRIPTS'
${projectScripts(options)}
DEPENDENCIES_SCRIPTS
echo ${options.key} > ${dependencyMarker}
# Only node_modules stays: no source, no package cache.
find . -name node_modules -prune -o \\( -type f -o -type l \\) -print0 | xargs -0 -r rm -f
# Of the package manager's caches, only pnpm's record that this exact lockfile passed its supply-chain policies: without
# it, a workflow's own \`pnpm install\` checks every package with the registry again (~8 s).
verified=/home/node/.cache/pnpm/lockfile-verified.jsonl
[ ! -f "$verified" ] || cp "$verified" /tmp/lockfile-verified.jsonl
rm -rf $added
[ ! -f /tmp/lockfile-verified.jsonl ] || { mkdir -p "$(dirname "$verified")" && mv /tmp/lockfile-verified.jsonl "$verified"; }
DEPENDENCIES_NODE
su node -s /bin/sh /workspace/.install.sh
rm /workspace/.install.sh
DEPENDENCIES_INSTALL
`;
};


/** Why a host neither builds nor uses dependency images, if it doesn't, from the environment its deploy gives it: that
 * always names a workspace image, the managed one unless the owner chose another. On unless setup ran with `0`. */
export const noDependencyImages = (host: { readonly EFFECT_CI_DEPENDENCY_IMAGES?: string | undefined; readonly EFFECT_CI_WORKSPACE_IMAGE?: string }, containersApi: boolean): string | undefined =>
  host.EFFECT_CI_DEPENDENCY_IMAGES === "0" ? "dependency images are off on this host"
    : (host.EFFECT_CI_WORKSPACE_IMAGE || managedImage) !== managedImage ? "this host has its own workspace image"
    : containersApi ? undefined : "this host has no Containers token to build images with";

/** What a repository's dependency image is now (Host object, `#dependencies/<repo>`). */
export interface DependencyImage {
  /** The image in use: its name, digest-pinned reference and dependency key. */
  readonly image?: { readonly name: string; readonly ref: string; readonly key: string };
  /** The last build that failed: the image it was for, its run, and why. The image in use stays. */
  readonly failed?: { readonly name: string; readonly run: string; readonly why: string };
}

/** What a run starts with: the project's image, or why its checks install. */
export interface DependencyChoice {
  /** What an install of this commit's dependencies depends on, with an image or without one. */
  readonly key?: string;
  /** `Dependencies.made`. */
  readonly made?: Readonly<Record<string, string>>;
  readonly imageRef?: string;
  readonly reason?: string;
  /** The CI.image the run needs: what a check starts from when its dependency image doesn't start. */
  readonly fallback?: string;
  /** The image a landed run asks for: built in the background. */
  readonly build?: { readonly name: string; readonly dependencies: Dependencies };
}

export const tooSlow = "the host took too long to read the commit's dependencies";

/** Choose a run's image. Only `landed` (a commit the host landed on the default branch) builds one. */
export const chooseDependencies = async (options: {
  readonly repo: string;
  readonly landed: () => Promise<boolean>;
  readonly key: () => Promise<DependencyKey>;
  /** How long to wait for `key`, in ms. */
  readonly limit: number;
  readonly current: () => Promise<DependencyImage | undefined>;
}): Promise<DependencyChoice> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const dependencies = await Promise.race([options.key(), new Promise<DependencyKey>(resolve => {
    timer = setTimeout(() => resolve({ reason: tooSlow }), options.limit);
  })]).finally(() => clearTimeout(timer));
  if ("reason" in dependencies) return { reason: dependencies.reason };
  const { key, made } = dependencies;
  const [name, current, landed] = await Promise.all([dependencyImageName(options.repo, dependencies), options.current(), options.landed()]);
  // The same dependencies, with a CLI that has others: used while a landed run builds the one with this host's.
  if (current?.image?.key === dependencies.key) return { key, made, imageRef: current.image.ref,
    ...(landed && current.image.name !== name ? { build: { name, dependencies } } : {}) };
  const build = landed ? { build: { name, dependencies } } : {};
  const failed = current?.failed && `build failed: ${current.failed.why} (run ${current.failed.run})`;
  // The key even without an image: a pass from an install counts in the image that holds the same install.
  if (current?.failed?.name === name) return { key, made, reason: `the image ${failed}`, ...build };
  return { key, made, reason: `no image has these dependencies yet; ${landed ? "this run started its build" : "one is built when they land on the default branch"}${failed ? `. The last ${failed}` : ""}`, ...build };
};

/** A build's run: one attempt a day for each image, so a failing build isn't repeated on every landing. */
export const dependencyRunId = (name: string, now: number) => `${name}-${new Date(now).toISOString().slice(0, 10)}`;

/** The image setup builds: from the commit the host landed as its default branch, never from what setup pushed. */
export const setupDependencies = async (options: {
  readonly repo: string;
  /** The default branch's commit, and whether the host landed it. */
  readonly head: () => Promise<{ readonly revision: string; readonly landed: boolean } | undefined>;
  readonly key: (revision: string) => Promise<DependencyKey>;
  readonly current: () => Promise<DependencyImage | undefined>;
}): Promise<{ readonly message: string; readonly build?: { readonly name: string; readonly dependencies: Dependencies; readonly revision: string } }> => {
  const head = await options.head();
  if (!head) return { message: "nothing has landed yet: the first push installs, and the commit it lands builds the project's image" };
  if (!head.landed) return { message: "the default branch has a commit this host didn't check; the next one that lands builds the project's image" };
  const dependencies = await options.key(head.revision);
  if ("reason" in dependencies) return { message: `no project image, each check installs: ${dependencies.reason}` };
  const [name, current] = await Promise.all([dependencyImageName(options.repo, dependencies), options.current()]);
  if (current?.image?.name === name) return { message: "the project's image is ready: checks install nothing" };
  return { message: `building the project's image from ${head.revision.slice(0, 7)}, the last commit that landed. It goes on in the background: until it is ready, checks install`, build: { name, dependencies, revision: head.revision } };
};
