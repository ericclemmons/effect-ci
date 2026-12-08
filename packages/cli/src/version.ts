import { existsSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const read = (manifest: string): string | undefined => {
  if (!existsSync(manifest)) return undefined
  const { name, version } = JSON.parse(readFileSync(manifest, "utf8")) as { name?: string; version?: string }
  return name === "effect-ci" ? version : undefined
}

/**
 * The `effect-ci` npm package running this CLI: the nearest enclosing
 * `effect-ci` package.json (the installed tarball), or, from a source checkout,
 * the repository's packages/effect-ci/package.json.
 */
export const cliPackage = (from: string = fileURLToPath(import.meta.url)): { readonly root: string; readonly version: string } | undefined => {
  for (let directory = dirname(from); directory !== dirname(directory); directory = dirname(directory)) {
    for (const root of [directory, join(directory, "packages", "effect-ci")]) {
      const version = read(join(root, "package.json"))
      if (version) return { root, version }
    }
  }
  return undefined
}

/** The version of the `effect-ci` npm package running this CLI. */
export const cliVersion = (from?: string): string | undefined => cliPackage(from)?.version
