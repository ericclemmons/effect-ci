// Builds the plan sandbox's SDK (plan-isolate.ts): effect, @effect-ci/ci and plan-runtime.ts as
// ESM modules sharing chunks, written to src/plan-sdk.generated.ts (gitignored). Runs on
// install (postinstall), and before whatever checks or bundles the Worker. A host's own install skips it
// (EFFECT_CI_INSTALL): it reads most of packages/, and each check depends on all its install read.
// The file names what it was built from (plan-sdk-source.ts), so a deploy refuses one from other source.
import { build } from "esbuild"
import { readdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs"
import { dirname, join, relative } from "node:path"
import { fileURLToPath } from "node:url"
import { sourceHash } from "../plan-sdk-source.ts"

const started = Date.now()
const app = join(dirname(fileURLToPath(import.meta.url)), "..")
const ci = realpathSync(join(app, "../../packages/ci"))
const effect = realpathSync(join(ci, "node_modules/effect"))
const entryPoints = {
  "effect/index": join(effect, "dist/index.js"),
  runtime: join(app, "src/plan-runtime.ts"),
  files: join(app, "src/plan-files.ts"),
  "project-fs": join(app, "src/plan-project-fs.ts"),
  "fs-promises": join(app, "src/plan-fs-promises.ts"),
  commands: join(app, "src/plan-commands.ts"),
  path: join(app, "src/plan-path.ts"),
  url: join(app, "src/plan-url.ts"),
  os: join(app, "src/plan-os.ts"),
  crypto: join(app, "src/plan-crypto.ts"),
  machine: join(app, "src/plan-machine.ts"),
}
// Every module a workflow can import from this repository's packages, by specifier: @effect-ci/ci/slack …
const packages = { "@effect-ci/ci": "ci", "@effect-ci/local-container": "local-container", "@effect-ci/github": "github", "@effect-ci/source-tools": "source-tools",
  "@effect-ci/cloudflare-dynamic-worker": "cloudflare-dynamic-worker" }
// Needs the host's machine (bundlers, Miniflare), never a workflow's plan.
const hostOnly = new Set(["@effect-ci/cloudflare-dynamic-worker", "@effect-ci/cloudflare-dynamic-worker/local", "@effect-ci/cloudflare-dynamic-worker/tests",
  "@effect-ci/cloudflare-dynamic-worker/test-service"])
const specifiers = {}
for (const [name, directory] of Object.entries(packages)) {
  const root = realpathSync(join(app, "../../packages", directory))
  for (const [subpath, file] of Object.entries(JSON.parse(readFileSync(join(root, "package.json"), "utf8")).exports)) {
    const specifier = name + subpath.slice(1)
    if (hostOnly.has(specifier) || typeof file !== "string") continue
    const entry = `${directory}/${subpath === "." ? "index" : subpath.slice(2)}`
    entryPoints[entry] = join(root, file)
    specifiers[specifier] = `sdk/${entry}.js`
  }
}
for (const file of readdirSync(join(effect, "dist")))
  if (file.endsWith(".js") && file !== "index.js") entryPoints[`effect/${file.slice(0, -3)}`] = join(effect, "dist", file)
const { outputFiles, metafile } = await build({
  entryPoints, metafile: true, bundle: true, splitting: true, format: "esm", platform: "neutral", minify: true, write: false,
  outdir: "/sdk", mainFields: ["module", "main"], conditions: ["workerd", "worker", "import"], external: ["node:*", "cloudflare:*"],
  absWorkingDir: ci, logLevel: "error",
  // The SDK reads the checkout through the pushed commit's files (plan-files.ts), whose own node:fs is workerd's.
  plugins: [{ name: "plan-files", setup: ({ onResolve, onLoad }) => {
    onResolve({ filter: /^node:fs$/ }, ({ importer }) =>
      importer === join(app, "src/plan-files.ts") ? { path: "node:fs", external: true } : { path: join(app, "src/plan-files.ts") })
    onResolve({ filter: /^node:(path|url)$/ }, ({ path, importer }) =>
      importer === join(app, "src/plan-path.ts") || importer === join(app, "src/plan-files.ts") ? { path, external: true } : { path: join(app, `src/plan-${path.slice(5)}.ts`) })
    // A plan has no real file to format: 1.2 MB the host Worker doesn't carry.
    onResolve({ filter: /^prettier\// }, ({ path }) => ({ path, namespace: "unused" }))
    onLoad({ filter: /.*/, namespace: "unused" }, () => ({ contents: "export default {}; export const format = async source => source" }))
  } }],
})
const modules = Object.fromEntries(outputFiles.map(file => [file.path.slice(1), file.text]).sort(([a], [b]) => a < b ? -1 : 1))
// The host strips the project's TypeScript with sucrase and finds its imports with es-module-lexer: one self-contained ESM module, so any bundler takes it.
const { outputFiles: [strip], metafile: stripped } = await build({ metafile: true, absWorkingDir: app, stdin: { contents: `export { transform } from "sucrase"; export { parse } from "es-module-lexer/js"`, resolveDir: app }, bundle: true, format: "esm", platform: "neutral",
  mainFields: ["module", "main"], minify: true, write: false, logLevel: "error" })
// Whole files only: another build on this machine may be reading the last one.
const replace = (name, text) => {
  const path = join(app, "src", name)
  writeFileSync(`${path}.${process.pid}`, text)
  renameSync(`${path}.${process.pid}`, path)
}
replace("ts-strip.generated.js", strip.text)
// What it is built from: each file esbuild read, what names the entry points, and this script.
const inputs = [...new Set([
  ...Object.keys(metafile.inputs).filter(input => !input.startsWith("unused:")).map(input => join(ci, input)),
  ...Object.keys(stripped.inputs).filter(input => input !== "<stdin>").map(input => join(app, input)),
  ...Object.values(packages).map(directory => join(app, "../../packages", directory, "package.json")),
  join(effect, "package.json"), fileURLToPath(import.meta.url),
].map(input => relative(app, input)))].sort()
// One that changed since (a branch switch) may be older in the build than in its hash.
const changed = inputs.find(input => statSync(join(app, input)).mtimeMs >= started)
if (changed) throw Error(`${changed} changed while the planner was built. Run this again: node scripts/plan-sdk.mjs (in ${app})`)
replace("plan-sdk.generated.ts", `// Generated by scripts/plan-sdk.mjs. Do not edit.\n// Built from ${JSON.stringify({ hash: sourceHash(app, inputs), inputs })}\n` +
  `/** The module each import specifier names. */\nexport const planSdkSpecifiers: Readonly<Record<string, string>> = ${JSON.stringify(specifiers)};\n` +
  `export const planSdkModules: Readonly<Record<string, string>> = ${JSON.stringify(modules)};\n`)
console.error(`plan-sdk: ${outputFiles.length} modules, ${Object.values(modules).reduce((n, text) => n + text.length, 0)} bytes`)
