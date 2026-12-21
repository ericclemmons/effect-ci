/** A project's dependencies, installed once into an image of its own, so its checks install nothing.
 *
 * - The key is everything that shapes an install: the lockfile, every workspace manifest's install
 *   fields, .npmrc, pnpm settings, pnpmfile, patches, and the image and tools it installs with.
 *   The host computes it from the commit (Artifacts) before a run's Containers start.
 * - Only a commit the host landed on the default branch builds an image: install scripts run a
 *   branch's code. Any run of that repository with the same key starts in it. The one exception is
 *   setup, before anything landed (setupDependencies): its image is temporary, never main's.
 * - The build is a run of its own (`dependencies-<name>`): no push or landing waits for it.
 * - A run without an image, or whose image doesn't start, installs, and says why.
 * - The layer holds node_modules only: no source, no package store, no credentials. */
import type { RequiredImage } from "./host-images.ts";
import { dependencyMarker, dependencyScripts, standaloneSetup } from "./standalone-program.ts";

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
  /** The project's CI.image they are installed on; the host's own image otherwise. */
  readonly base?: RequiredImage;
}
export type DependencyKey = Dependencies | { readonly reason: string };

/** The parts of an Artifacts repository the key reads. */
export interface DependencySource {
  readonly readCommit: (revision: string) => Promise<{ readonly treeHash: string } | null>;
  readonly readTree: (hash: string) => Promise<ReadonlyArray<{ readonly name: string; readonly type: string; readonly hash: string }> | null>;
  readonly readBlob: (hash: string) => Promise<{ readonly arrayBuffer: () => Promise<ArrayBuffer> } | null>;
}

const hex = async (value: string) => Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value))),
  byte => byte.toString(16).padStart(2, "0")).join("");

/** A project's scripts an install runs, in order. They read its source, so no image can hold their result:
 * a check whose dependencies came from an image runs them itself. */
export const installScripts = ["preinstall", "install", "postinstall", "prepare"] as const;

/** A manifest without what no install reads: its version (releases bump it), docs and other scripts.
 * A field not known to be harmless stays in the key. */
export const installManifest = (text: string): unknown => {
  const { version: _version, description: _description, scripts, ...rest } = JSON.parse(text) as Record<string, unknown>;
  const own = Object.fromEntries(Object.entries((scripts ?? {}) as Record<string, unknown>).filter(([name]) => (installScripts as ReadonlyArray<string>).includes(name)));
  return { ...rest, ...(Object.keys(own).length ? { scripts: own } : {}) };
};

/** The workspace's project directories, as its lockfile lists them. */
export const lockedProjects = (manager: DependencyManager, lockfile: string): ReadonlyArray<string> => {
  if (manager === "npm") return Object.keys((JSON.parse(lockfile) as { packages?: Record<string, unknown> }).packages ?? {})
    .filter(path => !path.split("/").includes("node_modules")).map(path => path || ".");
  // pnpm 11+ writes two YAML documents: its own version's, then the workspace's.
  const importers = [...lockfile.replace(/\r\n/g, "\n").matchAll(/^importers:\n((?:[ \t].*\n|\n)*)/gm)].map(match => match[1]!).join("");
  return [...new Set([...importers.matchAll(/^ {2}(?! )(.+?):(?: \{\})?$/gm)].map(match => match[1]!.replace(/^(['"])(.*)\1$/, "$2")))];
};

interface Manifest { readonly name?: unknown; readonly scripts?: Record<string, unknown>; readonly dependencies?: object; readonly devDependencies?: object; readonly optionalDependencies?: object }

/** Every install script of the workspace's projects, a project after the ones it depends on and the
 * root last, as a package manager runs them. */
export const orderedScripts = (projects: ReadonlyArray<{ readonly path: string; readonly manifest: unknown }>): Dependencies["scripts"] => {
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
  return [...ordered].flatMap(({ path, manifest }) => installScripts
    .filter(script => typeof (manifest as Manifest | null)?.scripts?.[script] === "string").map(script => ({ directory: path, script })));
};

/** An .npmrc that logs in, or reads a variable: its install needs a credential no image build gets. */
const npmrcCredential = /_auth|_password|username|\$\{|:\/\/[^/\s]*@/i;

/** The key of `revision`'s dependencies, for a project at the repository's root. */
export const dependencyKey = async (source: DependencySource, revision: string): Promise<DependencyKey> => {
  const commit = await source.readCommit(revision);
  if (!commit) return { reason: "the commit isn't readable yet" };
  const trees = new Map<string, Promise<ReadonlyArray<{ readonly name: string; readonly type: string; readonly hash: string }>>>();
  const tree = (hash: string) => {
    let entries = trees.get(hash);
    if (!entries) trees.set(hash, entries = source.readTree(hash).then(value => value ?? []));
    return entries;
  };
  const find = async (path: string) => {
    let hash = commit.treeHash;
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
    const blob = entry && entry.type !== "tree" ? await source.readBlob(entry.hash) : undefined;
    return blob ? new TextDecoder().decode(await blob.arrayBuffer()) : undefined;
  };
  const root = await tree(commit.treeHash);
  const has = (name: string) => root.some(entry => entry.name === name);
  if (!has("package.json")) return { reason: "no package.json at the repository's root" };
  for (const name of ["yarn.lock", "bun.lock", "bun.lockb"]) if (has(name)) return { reason: `${name.split(".")[0]} projects install in each check` };
  const lockfile = ["pnpm-lock.yaml", "npm-shrinkwrap.json", "package-lock.json"].find(has);
  if (!lockfile) return { reason: "no lockfile" };
  const manager = lockfile === "pnpm-lock.yaml" ? "pnpm" : "npm";
  const locked = await read(lockfile);
  if (locked === undefined) return { reason: `${lockfile} isn't readable` };
  const projects = [...new Set([".", ...lockedProjects(manager, locked)])].sort();
  if (projects.some(path => path.split("/").includes("..") || !/^[A-Za-z0-9_@+./ -]{1,300}$/.test(path)))
    return { reason: "a workspace project's directory is outside the repository or has an unusual name" };
  const manifests = await Promise.all(projects.map(async path => {
    const [manifest, npmrc] = await Promise.all([read(`${path}/package.json`), read(`${path}/.npmrc`)]);
    return { path, npmrc: npmrc ?? null, manifest: manifest === undefined ? null : installManifest(manifest) };
  }));
  if (manifests.some(({ npmrc }) => npmrc && npmrcCredential.test(npmrc))) return { reason: "its .npmrc needs a registry credential, which no image build gets" };
  // By content hash: none is parsed here.
  const files = await Promise.all(["pnpm-workspace.yaml", ".pnpmfile.cjs", ".pnpmfile.mjs", "patches", ".node-version", ".nvmrc", ".tool-versions", "mise.toml"]
    .map(async path => [path, (await find(path))?.hash ?? null] as const));
  // The base image and its tools (Node.js, pnpm), not the CLI's version: it changes no install.
  return { key: await hex(JSON.stringify(["v1", dependencyBase, standaloneSetup("any"), manager, lockfile, locked, manifests, files])), manager, lockfile,
    scripts: orderedScripts(manifests) };
};

/** The image's name, one per repository and key: repositories never share an image. */
export const dependencyImageName = async (repo: string, key: string, base?: RequiredImage) =>
  `image-${(await hex(JSON.stringify(["dependencies", repo, key, ...(base ? [base.image, base.path] : [])]))).slice(0, 12)}`;

/** Where a repository's image is recorded: one for its default Containers, one for each CI.image
 * Dockerfile. A changed Dockerfile's image replaces the one before it. */
export const dependencySlot = (repo: string, base?: RequiredImage) => base ? `${repo}#${base.path}` : repo;

/** @effect-ci/cloudflare's bakedNodeModulesMarker: its checkout keeps this lockfile's node_modules. */
const nodeModulesMarker = "/workspace/.effect-ci-node-modules";
/** Cloudflare refuses a layer with over 100,000 hard links. */
const maximumHardLinks = 90_000;

/** What `dependencyScripts` holds: the project's own install scripts, run from its checkout. */
export const projectScripts = ({ manager, scripts }: Pick<Dependencies, "manager" | "scripts">): string => ["set -e",
  ...scripts.map(({ directory, script }) => `(cd './${directory}' && ${manager === "pnpm" ? "pnpm --config.verify-deps-before-run=false" : "npm"} run ${script})`)].join("\n");

const installs: Readonly<Record<DependencyManager, string>> = { pnpm: "pnpm install --frozen-lockfile", npm: "npm ci" };

/** The image: the host's tools, then one layer with the commit's node_modules. The checkout is mounted
 * for that one command, never copied into a layer. Copies of a package pnpm keeps for different peers
 * stay hard-linked to one file. */
export const dependencyDockerfile = (options: Dependencies & { readonly cliVersion: string }): string => {
  const install = installs[options.manager];
  return `FROM ${options.base ? `effect-ci/${options.base.image}
USER root` : dependencyBase}
RUN <<'DEPENDENCIES_SETUP'
${standaloneSetup(options.cliVersion)}
rm -rf /root/.npm /tmp/*
DEPENDENCIES_SETUP
RUN --mount=type=bind,source=.,target=/mnt/source <<'DEPENDENCIES_INSTALL'
set -eu
install -d -o node -g node /workspace /workspace/repository
cat > /tmp/install.sh <<'DEPENDENCIES_NODE'
set -eu
export HOME=/home/node CI=true
cp -R /mnt/source/. /workspace/repository/
cd /workspace/repository
${install}
${options.manager === "pnpm" ? `store="$(pnpm store path)"
rm -rf "$store"
# The copies of one file share it. Too many links for one layer: every copy its own file.
if [ "$(find . -type f -links +1 | wc -l)" -gt ${maximumHardLinks} ]; then
  find . -name node_modules -type d -prune -exec rm -rf {} +
  ${install} --package-import-method=copy
  rm -rf "$(pnpm store path)"
fi` : ""}
echo "${options.lockfile} $(sha256sum ${options.lockfile} | cut -c1-64)" > ${nodeModulesMarker}
cat > ${dependencyScripts} <<'DEPENDENCIES_SCRIPTS'
${projectScripts(options)}
DEPENDENCIES_SCRIPTS
echo ${options.key} > ${dependencyMarker}
# Only node_modules stays: no source, no output of the project's own scripts, no package cache.
find . -name node_modules -prune -o \\( -type f -o -type l \\) -print0 | xargs -0 -r rm -f
# Of the caches, only pnpm's record that this exact lockfile passed its supply-chain policies: without
# it, a workflow's own \`pnpm install\` checks every package with the registry again (~8 s).
verified=/home/node/.cache/pnpm/lockfile-verified.jsonl
[ ! -f "$verified" ] || cp "$verified" /tmp/lockfile-verified.jsonl
rm -rf /home/node/.npm /home/node/.cache /home/node/.npmrc /home/node/.config/pnpm
[ ! -f /tmp/lockfile-verified.jsonl ] || { mkdir -p "$(dirname "$verified")" && cp /tmp/lockfile-verified.jsonl "$verified"; }
DEPENDENCIES_NODE
su node -s /bin/sh /tmp/install.sh
rm -rf /tmp/* /root/.npm
DEPENDENCIES_INSTALL
`;
};


/** What a repository's dependency image is now (Host object, `#dependencies/<repo>`). */
export interface DependencyImage {
  /** The image in use: its name and digest-pinned reference. */
  readonly image?: { readonly name: string; readonly ref: string;
    /** Setup built it before anything landed. Main's landed runs don't use it: the first one builds its own. */
    readonly temporary?: true };
  /** The last build that failed: the image it was for, and its run. The image in use stays. */
  readonly failed?: { readonly name: string; readonly run: string };
}

/** What a run starts with: the project's image, or why its checks install. */
export interface DependencyChoice {
  readonly key?: string;
  readonly imageRef?: string;
  readonly reason?: string;
  /** The CI.image the run needs: what a check starts from when its dependency image doesn't start. */
  readonly fallback?: string;
  /** The image a landed run asks for: built in the background. */
  readonly build?: { readonly name: string; readonly dependencies: Dependencies };
}

/** Choose a run's image. Only `landed` (a commit the host landed on the default branch) builds one. */
export const chooseDependencies = async (options: {
  readonly repo: string;
  /** The run's own CI.image. */
  readonly base?: RequiredImage;
  readonly landed: () => Promise<boolean>;
  readonly key: () => Promise<DependencyKey>;
  readonly current: () => Promise<DependencyImage | undefined>;
}): Promise<DependencyChoice> => {
  const { base } = options;
  const keyed = await options.key();
  if ("reason" in keyed) return { reason: keyed.reason };
  const dependencies: Dependencies = base ? { ...keyed, base } : keyed;
  const [name, current, landed] = await Promise.all([dependencyImageName(options.repo, dependencies.key, base), options.current(), options.landed()]);
  if (current?.image?.name === name && !(landed && current.image.temporary)) return { key: dependencies.key, imageRef: current.image.ref };
  const build = landed ? { build: { name, dependencies } } : {};
  if (current?.failed?.name === name) return { reason: `the image build failed (run ${current.failed.run})`, ...build };
  return { reason: landed ? "no image has these dependencies yet; this run started its build"
    : "no image has these dependencies yet; one is built when they land on the default branch", ...build };
};

/** A build's run: one attempt a day for each image, so a failing build isn't repeated on every landing. */
export const dependencyRunId = (name: string, now: number) => `dependencies-${name}-${new Date(now).toISOString().slice(0, 10)}`;

/** The image setup builds: from the commit the host landed as its default branch, or, only while the
 * branch doesn't exist, from the commit setup pushed (temporary). */
export const setupDependencies = async (options: {
  readonly repo: string;
  readonly pushed: string;
  /** The default branch's commit, and whether the host landed it. */
  readonly head: () => Promise<{ readonly revision: string; readonly landed: boolean } | undefined>;
  readonly key: (revision: string) => Promise<DependencyKey>;
  readonly current: () => Promise<DependencyImage | undefined>;
}): Promise<{ readonly message: string; readonly build?: { readonly name: string; readonly dependencies: Dependencies; readonly revision: string; readonly temporary: boolean } }> => {
  const head = await options.head();
  if (head && !head.landed) return { message: "the default branch has a commit this host didn't check; the next one that lands builds the project's image" };
  const revision = head?.revision ?? options.pushed;
  const dependencies = await options.key(revision);
  if ("reason" in dependencies) return { message: `no project image, each check installs: ${dependencies.reason}` };
  const [name, current] = await Promise.all([dependencyImageName(options.repo, dependencies.key), options.current()]);
  if (current?.image?.name === name && !(head && current.image.temporary)) return { message: "the project's image is ready: checks install nothing" };
  return { message: `building the project's image from ${revision.slice(0, 7)}: its tools and dependencies`, build: { name, dependencies, revision, temporary: !head } };
};
