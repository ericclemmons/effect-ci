// node pack.ts <directory>: the tarball npm publishes. `pnpm pack` builds it (prepack) and rewrites workspace: and catalog: specifiers.
import { execFileSync } from "node:child_process"
import { mkdirSync, readFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const here = dirname(fileURLToPath(import.meta.url))

export const pack = (destination: string): string => {
  const output = resolve(destination)
  mkdirSync(output, { recursive: true })
  execFileSync("pnpm", ["pack", "--pack-destination", output], { cwd: here, stdio: ["ignore", "ignore", "inherit"] })
  return join(output, `effect-ci-${JSON.parse(readFileSync(join(here, "package.json"), "utf8")).version}.tgz`)
}

if (process.argv[1] === fileURLToPath(import.meta.url)) console.log(pack(process.argv[2] ?? here))
