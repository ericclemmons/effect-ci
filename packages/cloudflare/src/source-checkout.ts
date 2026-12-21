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
