import assert from "node:assert/strict"
import test from "node:test"
import { packageCacheEnvironment } from "./internal.ts"
import { makeStepRenderer } from "./step-render.ts"

test("npm's warning about the variable a host sets for pnpm isn't shown, one about the project's own is", () => {
  const before = process.env.npm_config_store_dir
  const shown = (store: string) => {
    process.env.npm_config_store_dir = store
    const lines: string[] = [], render = makeStepRenderer({ write: line => lines.push(line) })
    render.output("lint", "stderr", 'npm warn Unknown env config "store-dir". This will stop working in the next major version of npm.\nnpm warn deprecated left@1.0.0\n')
    return lines
  }
  try {
    assert.deepEqual(shown(packageCacheEnvironment.npm_config_store_dir!), ["  lint │ npm warn deprecated left@1.0.0"])
    assert.equal(shown("/my/store").length, 2)
  } finally { if (before === undefined) delete process.env.npm_config_store_dir; else process.env.npm_config_store_dir = before }
})
