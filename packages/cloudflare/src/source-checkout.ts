/** Clean cached source state without discarding the runner's declared cache paths. */
export const cleanCheckoutCommand = (
  directory: string,
  cachePaths: ReadonlyArray<string> = [],
): ReadonlyArray<string> => {
  for (const path of cachePaths) {
    if (!path || path.startsWith("/") || path.split("/").includes("..")) {
      throw new Error(`Cache path must be relative to the repository: ${path}`)
    }
  }
  return ["git", "-C", directory, "clean", "-ffdx",
    ...cachePaths.map((path) => `--exclude=${path}`)]
}

/** A workspace image may bake one lockfile's install into /workspace/repository: this file
 * holds `<lockfile> <sha256>` of the lockfile it was installed from (Dockerfile.workspace). */
export const bakedNodeModulesMarker = "/workspace/.effect-ci-node-modules"
/** `sh -c bakedNodeModulesCheck sh <checkout> <marker>`: exits 0 when the checkout's lockfile is the baked one. */
export const bakedNodeModulesCheck = `read -r f h < "$2" && cd "$1" && [ -d node_modules ] && [ -f "$f" ] && ` +
  `[ "$(sha256sum "$f" | cut -c1-64)" = "$h" ]`

/** In `/workspace` of a project's image: the install it holds (image-install.ts). A commit's checkout takes it, once. */
export const imageInstallName = ".effect-ci-image-install.json"
/** What that leaves for the host's install step: the command of the install the commit uses, its trace beside it (`.json`),
 * or why it can't use it (`.why`). */
export const keptInstallName = ".effect-ci-kept-install"
const ownInstall = (task: string) => `node "$(dirname "$(readlink -f "$(command -v effect-ci)")")/image-install-main.js" ${task}`
/** `sh -c useImageInstall sh <checkout> <cache path>...`: exits 3 in a Container whose image holds no install. */
export const useImageInstall = `[ -f /workspace/${imageInstallName} ] || exit 3; ${ownInstall('use "$@"')}`
/** In the image's build, followed by `<checkout> <the install's command> <the checkout's .git before it>`. */
export const recordImageInstall = ownInstall("record")

/** A restored workspace's commit (a snapshot of some recent main), when it is `revision` or one of
 * its first parents: pinned as refs/effect-ci/baseline, so an undeepened fetch offers it as `have`
 * and brings only the commits after it. A cache only: the checkout still checks out `revision`
 * itself (`checkout --force FETCH_HEAD`, then `cleanCheckoutCommand`), whatever the snapshot held. */
export const restoredBaseline = async (
  run: (argv: ReadonlyArray<string>) => Promise<{ readonly exitCode: number; readonly stdout: string }>,
  directory: string, revision: string, ancestors: ReadonlyArray<string>,
): Promise<string | undefined> => {
  const head = (await run(["git", "-C", directory, "rev-parse", "--verify", "-q", "HEAD"])).stdout.trim()
  if (!/^[0-9a-f]{40}$/.test(head) || (head !== revision && !ancestors.includes(head))) return undefined
  const pinned = await run(["git", "-C", directory, "update-ref", "refs/effect-ci/baseline", head])
  return pinned.exitCode === 0 ? head : undefined
}
