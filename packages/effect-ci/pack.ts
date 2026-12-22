// node pack.ts <directory>: the tarball npm publishes.
//
// Alchemy's Cloudflare providers depend on its local-development runtime, and that on `workerd`,
// whose install script makes `pnpx effect-ci` stop and ask "Choose which packages to build" before
// any of our code runs. Setup never runs a Worker locally. So those two packages ship inside ours,
// code unchanged, beside stand-ins for the binaries only that runtime starts; what else they depend
// on becomes our dependency. The runtime's unenv preset ships inside too: `workerd` is its optional
// peer, and a project that once had `workerd` in its lockfile would keep it for that.
// No published package in the tree has an install script (publish.yml checks).
import { execFileSync } from "node:child_process"
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const here = dirname(fileURLToPath(import.meta.url))
const providers = "@alchemy.run/cloudflare"
const runtime = "@alchemy.run/cloudflare-runtime"
const preset = "@cloudflare/unenv-preset"
/** Started only to run a Worker locally. The runtime reads these exports when it loads. */
const standIns: Readonly<Record<string, ReadonlyArray<string>>> = {
  workerd: ["default", "compatibilityDate", "version"],
  "@puppeteer/browsers": ["Browser", "CDP_WEBSOCKET_ENDPOINT_REGEX", "Cache", "detectBrowserPlatform", "install", "launch", "resolveBuildId"],
  sharp: ["default"],
}

interface Manifest { name: string; version: string; dependencies?: Record<string, string>; [field: string]: unknown }
const read = (directory: string) => JSON.parse(readFileSync(join(directory, "package.json"), "utf8")) as Manifest
const write = (directory: string, manifest: object) => writeFileSync(join(directory, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`)

export const pack = (destination: string): string => {
  const output = resolve(destination)
  const work = mkdtempSync(join(tmpdir(), "effect-ci-pack-"))
  try {
    // pnpm pack runs prepack (the build) and rewrites workspace: and catalog: specifiers.
    execFileSync("pnpm", ["pack", "--pack-destination", work], { cwd: here, stdio: ["ignore", "ignore", "inherit"] })
    const file = `effect-ci-${read(here).version}.tgz`
    execFileSync("tar", ["-xzf", join(work, file), "-C", work])
    const root = join(work, "package")
    const manifest = read(root)
    const vendored = join(root, "dist", "node_modules")
    const dependencies = { ...manifest.dependencies }
    const providersAt = realpathSync(join(here, "node_modules", providers))
    // A package's own dependencies are its siblings in pnpm's layout.
    const runtimeAt = realpathSync(join(providersAt, "..", "..", runtime))
    const presetAt = realpathSync(join(runtimeAt, "..", "..", preset))
    const shipped = [[providers, providersAt], [runtime, runtimeAt], [preset, presetAt]] as const
    for (const [name, from] of shipped) {
      const to = join(vendored, name)
      cpSync(from, to, { recursive: true, filter: path => !path.slice(from.length).startsWith("/node_modules") && !/\.(map|d\.[cm]?ts)$/.test(path) })
      const { dependencies: own = {}, devDependencies: _dev, scripts: _scripts, ...rest } = read(to)
      for (const [dependency, range] of Object.entries(own)) {
        if (shipped.some(([name]) => name === dependency) || dependency in standIns) continue
        dependencies[dependency] ??= range
      }
      write(to, rest)
    }
    for (const [name, exports] of Object.entries(standIns)) {
      const to = join(vendored, name)
      mkdirSync(to, { recursive: true })
      write(to, { name, version: "0.0.0-effect-ci", type: "module", exports: "./index.js" })
      writeFileSync(join(to, "index.js"), exports.map(value => value === "default" ? 'export default ""\n' : `export const ${value} = undefined\n`).join(""))
    }
    for (const [name] of shipped) delete dependencies[name]
    write(root, { ...manifest, dependencies: Object.fromEntries(Object.entries(dependencies).sort(([a], [b]) => a < b ? -1 : 1)) })
    mkdirSync(output, { recursive: true })
    execFileSync("tar", ["-czf", join(output, file), "-C", work, "package"], { env: { ...process.env, COPYFILE_DISABLE: "1" } })
    return join(output, file)
  } finally { rmSync(work, { recursive: true, force: true }) }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) console.log(pack(process.argv[2] ?? here))
