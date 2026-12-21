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
