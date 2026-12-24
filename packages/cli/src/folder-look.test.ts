import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { askHelper } from "../../ci/src/folder-look.ts"

test("after a look that got no answer in time, every later one fails too: the late answer isn't taken for theirs", async t => {
  const folder = mkdtempSync(join(tmpdir(), "effect-ci-late-look-"))
  execFileSync("mkfifo", [join(folder, "ask"), join(folder, "answer")])
  // A helper that answers after a second.
  const helper = spawn("/bin/sh", ["-c", `exec 3>"${folder}/answer"; { read a; read b; sleep 1; echo '[["late","x"]]' >&3; sleep 5; } < "${folder}/ask"`], { stdio: "ignore" })
  t.after(() => { helper.kill("SIGKILL"); rmSync(folder, { recursive: true, force: true }) })
  const look = askHelper(folder, 300)
  await assert.rejects(look({ root: "/", files: [] }), /no answer/)
  await new Promise(done => setTimeout(done, 1200))
  await assert.rejects(look({ root: "/", files: [] }), /no answer/)
})
