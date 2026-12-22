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
/** What that leaves for the host's install step: the command of the install the commit uses, and beside it its trace
 * (`.json`), its variables and what it made outside the checkout; or why the commit can't use it (`.why`). */
export const keptInstallName = ".effect-ci-kept-install"
/** The variables an install had, written by the host's install step. */
export const installVariablesName = ".effect-ci-install-variables"
const ownInstall = (task: string) => `node "$(dirname "$(readlink -f "$(command -v effect-ci)")")/image-install-main.js" ${task}`
/** `sh -c useImageInstall sh <checkout> <cache path>...`: exits 3 in a Container whose image holds no install, or gave it to
 * an earlier checkout: what that kept goes, as this one starts clean. */
export const useImageInstall = `k=/workspace/${keptInstallName}; [ -f /workspace/${imageInstallName} ] || { [ ! -f $k ] || xargs -0 rm -rf -- < $k.outside; rm -f $k $k.*; exit 3; }; ${ownInstall('use "$@"')}`
/** In the image's build, before its install and followed by `<checkout>`; then after it, by `<checkout> <the install's command>`. */
export const beforeImageInstall = ownInstall("before"), recordImageInstall = ownInstall("record")

/** A restored workspace's commit (a snapshot of some recent main), when it is `revision` or one of
 * its first parents: pinned as refs/effect-ci/baseline, so an undeepened fetch offers it as `have`
 * and brings only the commits after it. A cache only: the checkout still checks out `revision`
 * itself (`checkout --force FETCH_HEAD`, then `cleanCheckoutCommand`), whatever the snapshot held. */
export const restoredBaseline = async (
  run: (argv: ReadonlyArray<string>) => Promise<{ readonly exitCode: number; readonly stdout: string }>,
  directory: string, revision: string, ancestors: Iterable<string> | AsyncIterable<string>,
): Promise<string | undefined> => {
  const head = (await run(["git", "-C", directory, "rev-parse", "--verify", "-q", "HEAD"])).stdout.trim()
  const known = async () => { for await (const ancestor of ancestors) if (ancestor === head) return true; return false }
  if (!/^[0-9a-f]{40}$/.test(head) || (head !== revision && !await known())) return undefined
  const pinned = await run(["git", "-C", directory, "update-ref", "refs/effect-ci/baseline", head])
  return pinned.exitCode === 0 ? head : undefined
}
