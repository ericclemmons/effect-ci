// Bundle the CLI and SDK for npm: workspace packages are inlined, npm
// dependencies stay external, and the SDK lives in one shared chunk so a
// project's `import * as CI from "effect-ci"` is the instance the CLI runs.
import { execFileSync } from "node:child_process"
import { cpSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { build, type Plugin } from "esbuild"

const here = dirname(fileURLToPath(import.meta.url))
const packages = join(here, "..")
const dist = join(here, "dist")
const sdk = join(packages, "ci", "src")
const sdkEntries = ["index", "command-diagnostics", "directory-deployment", "source-changes", "task-cache", "paths", "vite-plus", "input-evidence"]

const external: Plugin = {
  name: "external-npm-dependencies",
  setup(build) {
    build.onResolve({ filter: /^[^./]/ }, args =>
      args.path.startsWith("@effect-ci-testbed/") ? undefined : { path: args.path, external: true })
    // The local isolate bridge is rebundled at runtime from a file next to the chunk.
    build.onLoad({ filter: /cloudflare-dynamic-worker[\\/]src[\\/]local\.ts$/ }, args => ({
      loader: "ts", contents: readFileSync(args.path, "utf8").replace('"./local-bridge.ts"', '"./local-bridge.js"'),
    }))
  },
}

rmSync(dist, { recursive: true, force: true })
await build({
  entryPoints: [
    { in: join(packages, "cli", "src", "effect-ci.ts"), out: "effect-ci" },
    ...sdkEntries.map(name => ({ in: join(sdk, `${name}.ts`), out: name })),
  ],
  outdir: dist, bundle: true, splitting: true, format: "esm", platform: "node", target: "node24",
  chunkNames: "chunks/[name]-[hash]", plugins: [external], logLevel: "warning",
})
// The chunk that imports local.ts lives in dist/chunks; keep the bridge beside it.
await build({
  entryPoints: [join(packages, "cloudflare-dynamic-worker", "src", "local-bridge.ts")],
  outfile: join(dist, "chunks", "local-bridge.js"), bundle: true, format: "esm", platform: "neutral",
  conditions: ["workerd", "import"], external: ["node:*", "cloudflare:workers", "cloudflare:workflows"], logLevel: "warning",
})
execFileSync(process.execPath, [join(here, "node_modules", "typescript", "bin", "tsc"), "-p", join(sdk, "..", "tsconfig.json"),
  "--noEmit", "false", "--declaration", "--emitDeclarationOnly", "--rewriteRelativeImportExtensions",
  "--rootDir", sdk, "--outDir", join(dist, "types")], { stdio: "inherit" })
// Declarations: published `.js` specifiers, no test or oracle declarations.
const types = join(dist, "types")
for (const name of readdirSync(types)) {
  const path = join(types, name)
  if (name.endsWith(".test.d.ts") || name.endsWith(".oracle.d.ts")) rmSync(path)
  else writeFileSync(path, readFileSync(path, "utf8").replace(/(from\s+|import\()"(\.{1,2}\/[^"]+)\.ts"/g, '$1"$2.js"'))
}

// The self-hosted CI host for `effect-ci setup`: apps/effect-ci's Worker, built
// once with `cf build` and shipped as a Build Output template. Setup rewrites only
// its names and text bindings (packages/cli/src/setup.ts renderBuildOutput).
const app = join(packages, "..", "apps", "effect-ci")
const host = join(here, "host")
const hostEnv: NodeJS.ProcessEnv = { ...process.env, EFFECT_CI_PROFILE: "standalone", EFFECT_CI_WORKER_NAME: "effect-ci" }
for (const key of ["CLOUDFLARE_ACCOUNT_ID", "EFFECT_CI_PROJECT_ROOT", "EFFECT_CI_ARTIFACTS_NAMESPACE", "EFFECT_CI_INSTANCE_TYPE",
  "EFFECT_CI_MAX_RUNS", "EFFECT_CI_DEPLOY_REFS", "EFFECT_CI_DOCKERFILE", "EFFECT_CI_WORKSPACE_IMAGE"]) delete hostEnv[key]
rmSync(join(app, ".cloudflare", "output"), { recursive: true, force: true })
execFileSync(join(app, "node_modules", ".bin", "cf"), ["build"], { cwd: app, env: hostEnv, stdio: ["ignore", "ignore", "inherit"] })
rmSync(host, { recursive: true, force: true })
cpSync(join(app, ".cloudflare", "output", "v1"), host, { recursive: true, filter: source => !source.endsWith(".map") })
