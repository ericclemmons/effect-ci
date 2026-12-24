// Bundle the CLI and SDK for npm: workspace packages and `@cloudflare/*` are
// inlined, other npm dependencies stay external, and the SDK lives in one
// shared chunk so a project's `import * as CI from "effect-ci"` is the instance the CLI runs.
import { spawn } from "node:child_process"
import { once } from "node:events"
import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import * as NodeServices from "@effect/platform-node/NodeServices"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import { build, type Plugin } from "esbuild"

const here = dirname(fileURLToPath(import.meta.url))
const packages = join(here, "..")
const dist = join(here, "dist")
const sdk = join(packages, "ci", "src")
const sdkEntries = ["index", "internal", "command-diagnostics", "directory-deployment", "source-changes", "source-schemas", "task-cache", "paths", "vite-plus", "input-evidence", "slack", "discord", "ntfy", "google-chat", "project-node-main"]

/** Alchemy, for `ci setup` and `ci teardown`: only the code they use goes inside. As packages it is 340 MB in every install. */
const alchemy = /^(jose|alchemy|@alchemy\.run\/[^/]+|@distilled\.cloud\/[^/]+|@effect\/platform-node|@effect\/platform-node-shared)(\/|$)/
/** Only its local development starts these, and setup never does. */
const localOnly = /^(workerd|sharp|vite|rolldown|bun|react-devtools-core|@puppeteer\/browsers|@effect\/platform-bun|@alchemy\.run\/frontend-frameworks)(\/|$)/

/** Files of Alchemy that look for others of its files, which aren't in our package. Each is only for its local development or its
 * own repository, or is replaced below. Another one, after an update of Alchemy: read what it is for before it goes here. */
const lookups = [
  "@alchemy.run/cloudflare/lib/LocalRuntime.js", "@alchemy.run/cloudflare/lib/StateStore/Api.js", "@alchemy.run/cloudflare/lib/Workers/ViteChild.js",
  "@alchemy.run/cloudflare-runtime/dist/rolldown/plugins/nodejs-compat.js", "@alchemy.run/docker/lib/ContainerRuntime.js",
  "alchemy/lib/Bundle/Bundle.js", "alchemy/lib/Command/Dev.js", "alchemy/lib/Contributions.js", "alchemy/lib/Local/RpcProviderProxy.js", "alchemy/lib/Util/Node.js",
]

/** The Worker of Alchemy's State Store, which it otherwise builds from its own source on the account's first deploy
 * (`deployStateStoreWorker`). `made` is what it asked for: a deploy that asks for anything else fails. */
const stateStoreWorker = async () => {
  const at = (path: string) => new URL(path, import.meta.resolve("@alchemy.run/cloudflare/StateStore")).href
  const [{ API_MAIN, STATE_STORE_SCRIPT_NAME }, { getCompatibility }, { WorkerBundle }] = await Promise.all([import(at("Api.js")), import(at("../Workers/Compatibility.js")), import(at("../Workers/Sources/Rolldown.js"))])
  const made = { id: "Api", compatibility: getCompatibility({ main: API_MAIN }), exports: ["Store"], stack: { name: "CloudflareStateStore", stage: STATE_STORE_SCRIPT_NAME } }
  const { files } = await Effect.runPromise(Effect.gen(function* () {
    const bundler = yield* WorkerBundle
    return yield* bundler.build({ id: made.id, main: API_MAIN, compatibility: made.compatibility, stack: made.stack, extraOptions: undefined,
      entry: { kind: "effect", exports: { Store: { kind: "durableObject", constructor: Effect.never, services: Context.empty() } } } })
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)) as Effect.Effect<{ files: ReadonlyArray<{ path: string; content: string | Uint8Array }> }>)
  const code = files.filter(file => !file.path.endsWith(".map"))
  if (code.length !== 1) throw new Error(`Alchemy's State Store is ${code.length} files, not one: ${code.map(file => file.path).join(", ")}`)
  return { made: JSON.stringify(made), path: code[0]!.path, code: Buffer.from(code[0]!.content).toString("utf8").replace(/\n\/\/# sourceMappingURL=.*\s*$/, "\n") }
}
const stateStore = await stateStoreWorker()

const external: Plugin = {
  name: "external-npm-dependencies",
  setup(build) {
    build.onResolve({ filter: localOnly }, ({ path }) => ({ path, namespace: "local-only" }))
    build.onLoad({ filter: /./, namespace: "local-only" }, ({ path }) => ({
      contents: `module.exports = new Proxy({}, { get: (_, name) => name === "__esModule" ? false : () => { throw Error(${JSON.stringify(`${path} is only for Alchemy's local development`)}) } })`,
    }))
    // It looks up its own files as it loads, also for local development. They aren't there.
    build.onLoad({ filter: /[\\/]node_modules[\\/](@alchemy\.run|alchemy)[\\/].*\.m?js$/ }, args => {
      const text = readFileSync(args.path, "utf8")
      return text.includes("import.meta.resolve(") ? { loader: "js", contents: text.replaceAll("import.meta.resolve(", "(name => name)(") } : undefined
    })
    build.onResolve({ filter: /\/Sources\/Rolldown\.js$/ }, args => /[\\/]StateStore[\\/]Deploy\.js$/.test(args.importer) ? { path: "bundler", namespace: "state-store" } : undefined)
    build.onResolve({ filter: /^state-store-worker$/ }, () => ({ path: "worker", namespace: "state-store" }))
    build.onLoad({ filter: /^worker$/, namespace: "state-store" }, () => ({ contents: stateStore.code, loader: "text" }))
    build.onLoad({ filter: /^bundler$/, namespace: "state-store" }, () => ({ contents: `import * as Effect from "effect/Effect"
export const WorkerBundle = Effect.succeed({ build: ({ id, compatibility, entry, stack }) => {
  const asked = JSON.stringify({ id, compatibility, exports: Object.keys(entry.exports), stack })
  return asked === ${JSON.stringify(stateStore.made)}
    ? Effect.map(Effect.promise(() => import("state-store-worker")), worker => ({ files: [{ path: ${JSON.stringify(stateStore.path)}, content: worker.default }] }))
    : Effect.die(Error("This version of effect-ci has another State Store than the one it was asked for: " + asked))
} })` }))
    // `@cloudflare/*` is inlined with its own dependencies, except undici: Cloudflare
    // employees' npm config sends that scope to a registry that doesn't mirror it.
    build.onResolve({ filter: /^[^./]/ }, args => {
      if (/^(undici|effect|cloudflare:.*)(\/|$)/.test(args.path)) return { path: args.path, external: true }
      if (alchemy.test(args.path)) return undefined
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
    // `ci setup` and `ci teardown`, with Alchemy inside.
    { in: join(app, "infrastructure.ts"), out: "host-setup" },
    ...sdkEntries.map(name => ({ in: join(sdk, `${name}.ts`), out: name })),
    // Run by a host in its Containers.
    { in: join(packages, "cloudflare", "src", "check-reads-main.ts"), out: "check-reads-main" },
    { in: join(packages, "cloudflare", "src", "image-install-main.ts"), out: "image-install-main" },
    { in: join(sdk, "folder-look-main.ts"), out: "folder-look-main" },
  ],
  absWorkingDir: here, outdir: dist, bundle: true, splitting: true, format: "esm", platform: "node", target: "node22.19",
  chunkNames: "chunks/[name]-[hash]", plugins: [external], logLevel: "warning", metafile: true,
  // Inlined CommonJS packages ask for Node's own modules with it.
  banner: { js: `import { createRequire as nodeRequire } from "node:module"; const require = nodeRequire(import.meta.url);` },
})
const looked = Object.values(metafile.outputs).flatMap(({ inputs }) => Object.entries(inputs).flatMap(([input, { bytesInOutput }]) => {
  const path = /.*node_modules\/((?:alchemy|@alchemy\.run)\/.*)/.exec(input)?.[1]
  return bytesInOutput && path && /^(?!\s*(?:\*|\/\/)).*import\.meta\.(?:resolve|url|dirname|filename)/m.test(readFileSync(join(here, input), "utf8")) ? [path] : []
}))
const unknown = looked.filter(path => !lookups.includes(path))
if (unknown.length) throw new Error(`Alchemy looks for its own files somewhere new: ${unknown.join(", ")}. They aren't in our package (lookups, build.ts)`)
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
