// Bundle the CLI and SDK for npm: workspace packages and `@cloudflare/*` are
// inlined, other npm dependencies stay external, and the SDK lives in one
// shared chunk so a project's `import * as CI from "effect-ci"` is the instance the CLI runs.
import { spawn } from "node:child_process"
import { once } from "node:events"
import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { build, type Plugin } from "esbuild"

const here = dirname(fileURLToPath(import.meta.url))
const packages = join(here, "..")
const dist = join(here, "dist")
const sdk = join(packages, "ci", "src")
const sdkEntries = ["index", "internal", "command-diagnostics", "directory-deployment", "source-changes", "task-cache", "paths", "vite-plus", "input-evidence", "slack", "discord", "ntfy", "google-chat", "project-node-main"]

const external: Plugin = {
  name: "external-npm-dependencies",
  setup(build) {
    // `@cloudflare/*` is inlined with its own dependencies, except undici: Cloudflare
    // employees' npm config sends that scope to a registry that doesn't mirror it.
    build.onResolve({ filter: /^[^./]/ }, args => {
      if (args.path === "undici" || args.path.startsWith("undici/")) return { path: args.path, external: true }
      if (args.path.startsWith("@effect-ci/") || args.path.startsWith("@cloudflare/") || /[\\/]node_modules[\\/]/.test(args.importer)) return undefined
      return { path: args.path, external: true }
    })
    // The local isolate bridge is rebundled at runtime from a file next to the chunk.
    build.onLoad({ filter: /cloudflare-dynamic-worker[\\/]src[\\/]local\.ts$/ }, args => ({
      loader: "ts", contents: readFileSync(args.path, "utf8").replace('"./local-bridge.ts"', '"./local-bridge.js"'),
    }))
  },
}

/** Runs a Node program; the declarations and the repository browser build beside the bundles. */
const node = async (args: string[], cwd = here) => {
  const [status] = await once(spawn(process.execPath, args, { cwd, stdio: "inherit" }), "close")
  if (status !== 0) throw new Error(`node ${args.join(" ")} exited ${status}`)
}
const app = join(packages, "..", "apps", "effect-ci")
const host = join(here, "host")
const types = join(dist, "types")

rmSync(dist, { recursive: true, force: true })
rmSync(host, { recursive: true, force: true })
const declarations = node([join(here, "node_modules", "typescript", "bin", "tsc"), "-p", join(sdk, "..", "tsconfig.json"),
  "--noEmit", "false", "--declaration", "--emitDeclarationOnly", "--rewriteRelativeImportExtensions",
  "--rootDir", sdk, "--outDir", types])
// The plan sandbox's SDK, from this checkout: an install leaves it out or as it was (apps/effect-ci/package.json postinstall).
await node([join(app, "scripts", "plan-sdk.mjs")])
// The repository browser the Worker serves at /repos.
const browser = node([join(app, "node_modules", "vite", "bin", "vite.js"), "build", "--config", join(app, "repo-browser", "vite.config.ts"), "--logLevel", "warn"], app)
// Either failing fails the build where it is awaited, not as an unhandled rejection before that.
void Promise.allSettled([declarations, browser])

const { metafile } = await build({
  entryPoints: [
    { in: join(packages, "cli", "src", "effect-ci.ts"), out: "effect-ci" },
    ...sdkEntries.map(name => ({ in: join(sdk, `${name}.ts`), out: name })),
    // Run by a host in its Containers.
    { in: join(packages, "cloudflare", "src", "check-reads-main.ts"), out: "check-reads-main" },
    { in: join(packages, "cloudflare", "src", "image-install-main.ts"), out: "image-install-main" },
  ],
  absWorkingDir: here, outdir: dist, bundle: true, splitting: true, format: "esm", platform: "node", target: "node24",
  chunkNames: "chunks/[name]-[hash]", plugins: [external], logLevel: "warning", metafile: true,
})
// Inlined npm packages keep their license terms beside the code.
const inlined = new Set(Object.keys(metafile.inputs).flatMap(input => {
  const match = /node_modules\/(?:@[^/]+\/)?[^/]+\/(?!.*node_modules\/)/.exec(input)
  return match ? [join(here, input.slice(0, match.index + match[0].length))] : []
}))
writeFileSync(join(dist, "THIRD-PARTY-LICENSES.md"), [...inlined].sort().map(root => {
  const { name, version, license, repository } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"))
  const source = typeof repository === "string" ? repository : repository?.url
  const text = readdirSync(root).filter(file => /^(licen[cs]e|copying|notice)/i.test(file))
    .map(file => readFileSync(join(root, file), "utf8").trim()).join("\n\n")
  return `## ${name}@${version}\n\nLicense: ${license}\n${source ? `Source: ${source}\n` : ""}${text ? `\n\`\`\`\n${text}\n\`\`\`\n` : ""}`
}).join("\n"))
// The chunk that imports local.ts lives in dist/chunks; keep the bridge beside it.
await build({
  entryPoints: [join(packages, "cloudflare-dynamic-worker", "src", "local-bridge.ts")],
  outfile: join(dist, "chunks", "local-bridge.js"), bundle: true, format: "esm", platform: "neutral",
  conditions: ["workerd", "import"], external: ["node:*", "cloudflare:workers", "cloudflare:workflows"], logLevel: "warning",
})
await declarations
// Declarations: published `.js` specifiers, no test or oracle declarations.
for (const name of readdirSync(types)) {
  const path = join(types, name)
  if (name.endsWith(".test.d.ts") || name.endsWith(".oracle.d.ts")) rmSync(path)
  else writeFileSync(path, readFileSync(path, "utf8").replace(/(from\s+|import\()"(\.{1,2}\/[^"]+)\.ts"/g, '$1"$2.js"'))
}

// Ship a runtime-ready Worker, independent of cf configuration or Build Output.
// The repository browser goes inside, as text.
await browser
await build({
  entryPoints: [join(app, "src", "standalone-worker.ts")], outfile: join(host, "index.js"),
  bundle: true, format: "esm", platform: "neutral", target: "es2022", loader: { ".txt": "text" },
  conditions: ["workerd", "import"], external: ["cloudflare:*", "node:*"], logLevel: "warning",
})
