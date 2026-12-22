import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtempSync, writeFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import test, { after } from "node:test"

// Every temporary directory goes, even when a test fails.
const temporaryDirectories: string[] = []
const temporaryDirectory = (prefix: string) => {
  const directory = mkdtempSync(prefix)
  temporaryDirectories.push(directory)
  return directory
}
after(() => {
  for (const directory of temporaryDirectories) rmSync(directory, { recursive: true, force: true })
})

const ci = fileURLToPath(new URL("../../ci/src/index.ts", import.meta.url))
const bin = fileURLToPath(new URL("./effect-ci.ts", import.meta.url))

function fixture(fail = false) {
  const root = temporaryDirectory(join(tmpdir(), "effect-ci-nested-events-"))
  writeFileSync(join(root, "child.mjs"), `import * as CI from ${JSON.stringify(ci)};
    const action=CI.step('inner',function*(){
      console.log('nested-event-fd='+String(process.env.EFFECT_CI_EVENT_FD));
      ${fail ? "throw Error('actual nested failure');" : ""}
    });
    await CI.runPromise(CI.workflow('nested',()=>action),{output:'silent'});`)
  writeFileSync(join(root, "workflow.ts"), `import * as CI from ${JSON.stringify(ci)};
    const checkout=CI.step('checkout',function*(){const source=yield*CI.Source;return yield* source.checkout()});
    const command=CI.step('command',function*(){const w=yield*checkout;return yield* w.exec('node child.mjs')});
    export default CI.workflow('outer',()=>command);`)
  return root
}

for (const fail of [false, true]) test(`nested SDK execution isolates the parent's event pipe (failure=${fail})`, () => {
  const root = fixture(fail)
  const result = spawnSync(process.execPath, [bin, "run", "--workflow", join(root, "workflow.ts"), "--format=text"], {
    cwd: root, encoding: "utf8", timeout: 15_000,
    env: { ...process.env, EFFECT_CI_EVENT_FD: "3" },
    stdio: ["ignore", "pipe", "pipe", "pipe"],
  })
  assert.equal(result.status, fail ? 1 : 0, result.stderr)
  assert.match(result.stdout, /nested-event-fd=undefined/)
  assert.doesNotMatch(result.stderr, /invalid argument, write|bad file descriptor/)
  const events = String(result.output[3]).trim().split("\n").map(line => JSON.parse(line))
  assert.ok(events.length > 0)
  assert.ok(events.every(event => event.workflowId === "outer"))
  assert.ok(events.some(event => event.type === "step.status" && event.stepId === "command" &&
    event.status === (fail ? "failed" : "complete")))
  if (fail) assert.match(result.stderr, /actual nested failure/)
})

test("an actually broken parent event pipe still fails closed", () => {
  const root = fixture()
  const result = spawnSync(process.execPath, [bin, "run", "--workflow", join(root, "workflow.ts"), "--format=text"], {
    cwd: root, encoding: "utf8", timeout: 15_000,
    env: { ...process.env, EFFECT_CI_EVENT_FD: "99999" },
  })
  assert.equal(result.status, 1)
  assert.match(result.stderr, /write|descriptor/)
})

test("a command a host check runs doesn't inherit the host's control variables", () => {
  const root = temporaryDirectory(join(tmpdir(), "effect-ci-host-control-"))
  writeFileSync(join(root, "workflow.ts"), `import * as CI from ${JSON.stringify(ci)};import * as Config from "effect/Config";
    const checkout=CI.step('checkout',function*(){const source=yield*CI.Source;return yield* source.checkout()});
    const command=CI.step('command',function*(){const w=yield*checkout;return yield* w.exec('node -p "JSON.stringify([process.env.EFFECT_CI_IMAGE,process.env.EFFECT_CI_HOSTED_APPROVALS,process.env.EFFECT_CI_HOST_CHECK,process.env.KEEP])"')}).pipe(CI.env({KEEP:Config.String('KEEP')}));
    export default CI.workflow('outer',()=>command);`)
  const result = spawnSync(process.execPath, [bin, "run", "--workflow", join(root, "workflow.ts"), "--format=text"], {
    cwd: root, encoding: "utf8", timeout: 15_000,
    env: { ...process.env, EFFECT_CI_IMAGE: "default", EFFECT_CI_HOSTED_APPROVALS: "1", EFFECT_CI_HOST_CHECK: "1", KEEP: "kept" },
  })
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /\[null,null,null,"kept"\]/)
})
