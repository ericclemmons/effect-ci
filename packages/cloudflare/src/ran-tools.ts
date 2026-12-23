/** The exact versions of the tools a check's Container ran it with, read from files: no command starts. */
import { readFileSync, readlinkSync } from "node:fs"
import { join } from "node:path"
import { projectNodeHome } from "@effect-ci/ci/project-node"

/** The host's own setup installs these. Others a project's CI.image has are in that image's name. */
const packages = new Set(["git", "curl", "python3", "jq", "libatomic1", "openssh-client", "procps", "unzip", "xz-utils", "zip", "zstd"])

/** `root` is the checkout, `system` where the machine's own files are. */
export const ranTools = (root: string, system = "/"): Readonly<Record<string, string>> => {
  const read = (...path: ReadonlyArray<string>) => { try { return readFileSync(join(...path), "utf8") } catch { return undefined } }
  const global = join(system, "usr/local/lib/node_modules"), own = join(system, projectNodeHome, "current")
  const version = (text: string | undefined): string | undefined => { try { return text && JSON.parse(text).version } catch { return undefined } }
  let project: string | undefined
  try { project = readlinkSync(own) } catch {}
  // pnpm starts the version a project pins; its install says which one that was.
  const pnpm = /["']?packageManager["']?:\s*["']?pnpm@([^\s"',+]+)/.exec(read(root, "node_modules/.modules.yaml") ?? "")?.[1]
  const installed = (read(system, "var/lib/dpkg/status") ?? "").split("\n\n").flatMap(entry => {
    const name = /^Package: (.+)$/m.exec(entry)?.[1], version = /^Version: (.+)$/m.exec(entry)?.[1]
    return name && version && packages.has(name) ? [[name, version] as const] : []
  })
  return Object.fromEntries(Object.entries({
    node: project ?? process.versions.node,
    npm: version(project ? read(own, "lib/node_modules/npm/package.json") : read(global, "npm/package.json")),
    pnpm: pnpm ?? version(read(global, "pnpm/package.json")),
    ...Object.fromEntries(installed),
  }).filter((entry): entry is [string, string] => typeof entry[1] === "string"))
}
