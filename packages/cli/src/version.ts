import { existsSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const read = (manifest: string): string | undefined => {
  if (!existsSync(manifest)) return undefined
  const { name, version } = JSON.parse(readFileSync(manifest, "utf8")) as { name?: string; version?: string }
  return name === "effect-ci" ? version : undefined
}

/**
 * The version of the `effect-ci` npm package running this CLI: the nearest
 * enclosing `effect-ci` package.json (the installed tarball), or, from a source
 * checkout, the repository's packages/effect-ci/package.json.
 */
export const cliVersion = (from: string = fileURLToPath(import.meta.url)): string | undefined => {
  for (let directory = dirname(from); directory !== dirname(directory); directory = dirname(directory)) {
    const version = read(join(directory, "package.json")) ?? read(join(directory, "packages", "effect-ci", "package.json"))
    if (version) return version
  }
  return undefined
}
