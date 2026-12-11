import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8")

test("the example owns its binding, native dispatch and container image", () => {
  const config = read("cloudflare.config.ts")
  assert.match(config, /ARTIFACTS: bindings\.artifacts\(\{ namespace: "default" \}\)/)
  assert.match(config, /entrypoint: "\.\/src\/worker\.ts"/)
  assert.match(config, /name: "effect-ci-artifacts-source-checks"/)
  assert.match(config, /dockerfile: "\.\/Dockerfile"/)
  assert.match(read("Dockerfile"), /sandbox-shim/)
  assert.match(read("src/worker.ts"), /this\.env\.ARTIFACTS\.get\(event\.payload\.repository\)/)
  assert.match(read("src/worker.ts"), /import workflow from "\.\.\/\.agents\/ci\.ts"/)
})

test("no example implementation or configuration imports another example or app", () => {
  for (const path of ["cloudflare.config.ts", "vite.config.ts", "tsconfig.json", "Dockerfile", "src/worker.ts",
    ".agents/ci.ts", ".agents/ci/actions.ts"]) {
    assert.doesNotMatch(read(path), /(?:\.\.\/){2,}.*(?:apps|examples)\//, path)
    assert.doesNotMatch(read(path), /apps\/example-runner|custom-runner-image/, path)
  }
  assert.ok(!Object.hasOwn(JSON.parse(read("tsconfig.json")), "extends"))
})
