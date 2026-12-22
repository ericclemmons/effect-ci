// CI.fromPackageJson knows the scripts an imported package.json has: a typo is a type error, and an error of the plan.
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import * as CI from "./index.ts"

const scripts = { lint: "oxlint", test: "node --test", build: "vite build" }

test("a misspelled script is a type error; correct code has none, also with noUncheckedIndexedAccess", t => {
  const repository = fileURLToPath(new URL("../../../", import.meta.url))
  // Inside this package, so it finds TypeScript's settings and Effect.
  const project = mkdtempSync(join(repository, "packages/ci/.script-names-"))
  t.after(() => rmSync(project, { recursive: true, force: true }))
  writeFileSync(join(project, "package.json"), JSON.stringify({ type: "module", scripts }))
  writeFileSync(join(project, "tsconfig.json"), JSON.stringify({ extends: "../../../tsconfig.json", include: ["*.ts"],
    compilerOptions: { noUncheckedIndexedAccess: true, resolveJsonModule: true, types: ["node"] } }))
  const ci = (names: string) => `import * as CI from "../src/index.ts"
import manifest from "./package.json" with { type: "json" }
export const { ${names} } = CI.fromPackageJson(manifest).steps
export const deploy = CI.step("deploy", function* () { yield* (yield* build).exec("npm run deploy") })
export default CI.on(["Push"], CI.all([lint, build, deploy]))
`
  writeFileSync(join(project, "right.ts"), ci("lint, build"))
  writeFileSync(join(project, "typo.ts"), ci("lint, biuld: build"))
  const { stdout } = spawnSync(join(repository, "node_modules/.bin/tsc"), ["-p", project, "--pretty", "false"], { encoding: "utf8" })
  // This package's own source isn't written for that setting; a project reads its published types.
  const errors = stdout.split("\n").filter(line => /(^|\/)(right|typo)\.ts\(/.test(line))
  assert.match(errors[0] ?? stdout, /typo\.ts\(3,\d+\): error TS\d+: Property 'biuld' does not exist/)
  assert.ok(errors.every(line => /typo\.ts\(/.test(line)), errors.join("\n"))
})

test("without types, a misspelled script says which ones there are", async () => {
  const manifest: { readonly scripts: Record<string, string> } = { scripts }
  const { steps } = CI.fromPackageJson(manifest, { tasks: ["docs"] })
  const message = 'package.json has no script "biuld". It has: lint, test, build, docs'
  assert.throws(() => { const { biuld } = steps; return biuld }, { message })
  await assert.rejects(CI.runPromise(CI.workflow("w", function* () { yield* steps.biuld! }), { mode: "plan", output: "silent" }),
    (error: Error) => String(error.message).includes(message))
  assert.deepEqual(Object.keys(steps), ["lint", "test", "build", "docs"])
})
