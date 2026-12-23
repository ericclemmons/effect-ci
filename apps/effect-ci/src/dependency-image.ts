/** A project's own install, kept in an image of its own: a check starts from it and installs nothing, as long as nothing
 * that install read has changed (@effect-ci/cloudflare's image-install.ts). Otherwise it installs from the same
 * image's downloads.
 *
 * - The host built it from a commit it landed on the default branch: install scripts run a branch's code. Only runs of
 *   that repository start from it.
 * - The build is a run of its own (`dependencies-<name>`): no push or landing waits for it. It gets no credential.
 * - A landing whose lockfile or tool files changed starts the next build, and so does the first one after a host update:
 *   in an image with an older CLI, each check would download the new one. Until then the old image serves.
 * - A run without an image, or whose image doesn't start, installs, and says why. */
import type { IdentifiedImage } from "./host-images.ts";
import { MissingObject, readEntries } from "./read-object.ts";
import { hostImageName, constantEnvironment } from "@effect-ci/ci/internal";
import { nodeFiles } from "@effect-ci/ci/project-node";
import { beforeImageInstall, recordImageInstall } from "../../../packages/cloudflare/src/source-checkout.ts";
import { managedImage, projectInstall, standaloneSetup } from "./standalone-program.ts";

/** What `cloudflare/debian-trixie` is built from (Dockerfile.workspace). */
export const dependencyBase = "node:24.20.0-trixie-slim@sha256:a747ad80c8a161b650d79a6da9c422005b91148b18b8d2c669eb5a0b7c07e600";

const lockfiles = ["pnpm-lock.yaml", "package-lock.json", "npm-shrinkwrap.json", "yarn.lock", "bun.lock", "bun.lockb"];
/** The one list of what creates a project's packages and tools, at its repository's root. What else an install reads, its
 * trace knows: that installs again, but builds no image. */
export const installFiles: ReadonlyArray<string> = [...lockfiles, ...nodeFiles, "pnpm-workspace.yaml", "patches", ".npmrc", ".pnpmfile.cjs", ".pnpmfile.mjs",
  ".yarnrc", ".yarnrc.yml", ".yarn", "bunfig.toml", ".gitattributes"];

export interface Dependencies {
  /** `installFiles` as this commit has them: a pass counts for another commit with the same key, whatever installed them. */
  readonly key: string;
  /** Each of them, with its hash, to name the one that changed. */
  readonly made: Readonly<Record<string, string>>;
  /** The CLI the image is built with. Not in the key: it changes no install. */
  readonly cliVersion: string;
  /** What sets up its tools: the image is named after it. Handed to the build, as Cloudflare may run that with the code of the host's previous version. */
  readonly setup: string;
  /** The project's CI.image they are installed on; the host's own image otherwise. */
  readonly base?: IdentifiedImage;
}
export type DependencyKey = Dependencies | { readonly reason: string };

/** The parts of an Artifacts repository the key reads. */
export interface DependencySource {
  readonly readCommit: (revision: string) => Promise<{ readonly treeHash: string } | null>;
  readonly readTree: (hash: string) => Promise<ReadonlyArray<{ readonly name: string; readonly type: string; readonly hash: string }> | null>;
}

const hex = async (value: string) => Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value))),
  byte => byte.toString(16).padStart(2, "0")).join("");

/** The key of `revision`'s dependencies, for a project at the repository's root: two reads. */
export const dependencyKey = async (source: DependencySource, revision: string, cliVersion: string, base?: IdentifiedImage): Promise<DependencyKey> => {
  const commit = await source.readCommit(revision);
  if (!commit) return { reason: "the commit isn't readable yet" };
  try {
    const root = await readEntries("the commit's root folder", commit.treeHash, hash => source.readTree(hash));
    const files = root.filter(({ name }) => installFiles.includes(name)).map(({ name, type, hash }) => [name, type, hash] as const).sort(([a], [b]) => a < b ? -1 : 1);
    const has = (names: ReadonlyArray<string>) => files.some(([name]) => names.includes(name));
    if (!has(["package.json"])) return { reason: "no package.json at the repository's root" };
    if (!has(lockfiles)) return { reason: "no lockfile" };
    // Its context is the whole repository: every commit would need an image of its own.
    if (base && !base.inputs && !base.path.includes("/")) return { reason: `its CI.image is built from the repository's root (${base.path})` };
    return { key: await hex(JSON.stringify(["dependencies", files])), made: Object.fromEntries(files.map(([name, , hash]) => [name, hash.slice(0, 12)])), cliVersion, setup: standaloneSetup(cliVersion), ...(base ? { base } : {}) };
  // Taken for absent, a file would key an image this commit's install doesn't match.
  } catch (error) { if (error instanceof MissingObject) return { reason: `the host couldn't read ${error.what}` }; throw error; }
};

const known = new Map<string, DependencyKey>();
/** `dependencyKey` of a commit on this host, read once: its files never change. The queue asks for it, then main as the commit lands. */
export const commitDependencyKey = async (repo: string, open: () => Promise<DependencySource & Disposable>, revision: string, cliVersion: string, base?: IdentifiedImage): Promise<DependencyKey> => {
  const asked = JSON.stringify([repo, revision, cliVersion, base]), before = known.get(asked);
  if (before) return before;
  using source = await open();
  const key = await dependencyKey(source, revision, cliVersion, base);
  // Why there is none may pass: a commit that isn't readable yet.
  if ("key" in key) known.set(asked, key);
  if (known.size > 20) known.delete(known.keys().next().value!);
  return key;
};

/** What a run's steps execute in, by content. Another Container size is another one: a tool may choose what it does by the
 * CPUs and memory it finds. */
export const contentsOf = (parts: ReadonlyArray<string | null>, instance: unknown): Promise<string> =>
  hex(JSON.stringify(["image-contents", "v1", ...parts, instance, constantEnvironment]));

/** What an image is built on, such as a release of Debian, how it holds its install, and the variables that install had: one
 * built on another isn't used. */
export const imageFoundation = (base?: IdentifiedImage) => `v2 ${base ? base.name : managedImage} ${JSON.stringify(constantEnvironment)}`;

/** The image's name and registry tag, one per repository, key, base image and setup with its CLI's version: repositories never share an image.
 * No pass depends on it: built again after a release, it reruns nothing.
 * Never `image-…`: those are CI.image names. Long enough that no one can search for a commit whose image takes another repository's name. */
export const dependencyImageName = async (repo: string, { key, setup, base }: Pick<Dependencies, "key" | "setup" | "base">) =>
  hostImageName("dependencies", await hex(JSON.stringify(["dependencies", repo, key, imageFoundation(base), dependencyBase, setup, ...(base ? [base.path] : [])])));

/** Where a repository's image is recorded: one for its default Containers, one for each CI.image
 * Dockerfile. A changed Dockerfile's image replaces the one before it. */
export const dependencySlot = (repo: string, base?: IdentifiedImage) => base ? `${repo}#${base.path}` : repo;

/** The image: the host's tools, then one layer with what the project's own install left, scripts and all, and its
 * downloads. The checkout is mounted for that one command, never copied into a layer. */
export const dependencyDockerfile = (options: Omit<Dependencies, "made">, install: string): string => `FROM ${options.base ? `effect-ci/${options.base.image}
USER root` : dependencyBase}
RUN <<'DEPENDENCIES_SETUP'
[ -e /root/.npm ] || npm=/root/.npm
${options.setup}
rm -rf ${"${npm:-}"}
${options.cliVersion === "latest" ? "effect-ci --version >/dev/null" : `[ "$(effect-ci --version)" = '${options.cliVersion}' ]`} || { echo "effect-ci ${options.cliVersion} doesn't start in this image" >&2; exit 1; }
DEPENDENCIES_SETUP
RUN --mount=type=bind,source=.,target=/mnt/source <<'DEPENDENCIES_INSTALL'
set -eu
install -d -o node -g node /workspace /workspace/repository
cat > /workspace/.install.sh <<'DEPENDENCIES_NODE'
set -eu
export HOME=/home/node
# The settings of a check's own commands. Off: pnpm would keep what an install script made here, and give it to a later
# install of another commit.
export ${Object.entries({ ...constantEnvironment, ...(install.startsWith("pnpm ") ? { npm_config_side_effects_cache: "false", pnpm_config_side_effects_cache: "false" } : {}) }).map(([name, value]) => `${name}=${value}`).join(" ")}
cd /workspace/repository
cp -R /mnt/source/. .
# A commit of its own, as in a check's checkout: an install that asks for the commit counts for no other.
git init -q; git add -A -f
git -c user.name=effect-ci -c user.email=effect-ci@localhost commit -q --allow-empty -m install; git checkout -q --detach
${beforeImageInstall} "$PWD"
${projectInstall(install)}
${recordImageInstall} "$PWD" '${install}'
DEPENDENCIES_NODE
# What Cloudflare gives a check's command of its image: PATH, and none of the image's other variables (such as NODE_VERSION).
env -i PATH="$PATH" su node -s /bin/sh /workspace/.install.sh
rm /workspace/.install.sh
DEPENDENCIES_INSTALL
`;

/** Why a host neither builds nor uses dependency images, if it doesn't, from the environment its deploy gives it: that
 * always names a workspace image, the managed one unless the owner chose another. On unless setup ran with `0`. */
export const noDependencyImages = (host: { readonly EFFECT_CI_DEPENDENCY_IMAGES?: string | undefined; readonly EFFECT_CI_WORKSPACE_IMAGE?: string }, containersApi: boolean): string | undefined =>
  host.EFFECT_CI_DEPENDENCY_IMAGES === "0" ? "dependency images are off on this host"
    : (host.EFFECT_CI_WORKSPACE_IMAGE || managedImage) !== managedImage ? "this host has its own workspace image"
    : containersApi ? undefined : "this host has no Containers token to build images with";

/** What a repository's dependency image is now (Host object, `#dependencies/<repo>`). */
export interface DependencyImage {
  /** The image in use: its name, digest-pinned reference, the key it was built for and what it is built on. */
  readonly image?: { readonly name: string; readonly ref: string; readonly key: string; readonly foundation: string };
  /** The last build that failed: the image it was for, its run, and why. The image in use stays. */
  readonly failed?: { readonly name: string; readonly run: string; readonly why: string };
  /** The image being built, by which run, since when. */
  readonly building?: { readonly name: string; readonly run: string; readonly at: number };
}

/** What a run starts with: the project's image, or why its checks install. */
export interface DependencyChoice {
  /** What an install of this commit's dependencies depends on, with an image or without one. */
  readonly key?: string;
  /** `Dependencies.made`. */
  readonly made?: Readonly<Record<string, string>>;
  readonly imageRef?: string;
  /** The image was built for other lockfiles or tool files. */
  readonly older?: true;
  readonly reason?: string;
  /** The CI.image the run needs: what a check starts from when its dependency image doesn't start. */
  readonly fallback?: string;
  /** The image a landed run asks for: built in the background. */
  readonly build?: { readonly name: string; readonly dependencies: Dependencies };
}

export const tooSlow = "the host took too long to read the commit's dependencies";

/** A build says when it ends, unless its run was lost: after this long, in ms, it isn't running. */
const longestBuild = 3_600_000;
/** What three small projects took, from the landing to the image in use. */
const buildTime = "a small project's takes about 3 minutes";

/** Choose a run's image. Only `landed` (a commit the host landed on the default branch) builds one. */
export const chooseDependencies = async (options: {
  readonly repo: string;
  readonly landed: () => Promise<boolean>;
  readonly key: () => Promise<DependencyKey>;
  /** How long to wait for `key`, in ms. */
  readonly limit: number;
  readonly current: () => Promise<DependencyImage | undefined>;
  readonly now?: number;
}): Promise<DependencyChoice> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const dependencies = await Promise.race([options.key(), new Promise<DependencyKey>(resolve => {
    timer = setTimeout(() => resolve({ reason: tooSlow }), options.limit);
  })]).finally(() => clearTimeout(timer));
  if ("reason" in dependencies) return { reason: dependencies.reason };
  const { key, made } = dependencies;
  const [name, current, landed] = await Promise.all([dependencyImageName(options.repo, dependencies), options.current(), options.landed()]);
  const build = landed && current?.image?.name !== name ? { build: { name, dependencies } } : {};
  const failed = current?.failed && `build failed: ${current.failed.why} (run ${current.failed.run})`;
  // Whatever it was built for: a check finds out there whether the install in it is this commit's, and else has its downloads.
  if (current?.image?.foundation === imageFoundation(dependencies.base)) return { key, made, imageRef: current.image.ref,
    ...(current.image.key === key ? {} : { older: true as const }), ...build };
  // The key even without an image: a pass from an install counts in the image that holds the same install.
  const now = options.now ?? Date.now(), run = dependencyRunId(name, now), { building } = current ?? {};
  // This landing starts it, unless today's attempt failed.
  const by = building && now - building.at < longestBuild ? building : landed && current?.failed?.run !== run ? { run, at: now } : undefined;
  if (!by && current?.failed?.name === name) return { key, made, reason: `the image ${failed}`, ...build };
  // One line without `;`: a check's terminal shows it up to there (standalone-program.ts installedBy).
  return { key, made, reason: `the project has no image yet: ${by ? `it is being built since ${new Date(by.at).toISOString().slice(11, 16)} UTC (${by.run}), and ${buildTime}` : "one is built when a commit lands on the default branch"}${failed ? `. The last ${failed}` : ""}`, ...build };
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
  // Only the host's own part is another: not for a project that may get no push for weeks.
  if (current?.image?.key === dependencies.key && current.image.foundation === imageFoundation(dependencies.base))
    return { message: "the project's image is ready: checks install nothing. The next commit that lands builds it again for this version of the host, in the background" };
  return { message: `building the project's image from ${head.revision.slice(0, 7)}, the last commit that landed. It goes on in the background: until it is ready, checks install (${buildTime})`, build: { name, dependencies, revision: head.revision } };
};
