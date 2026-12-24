import assert from "node:assert/strict"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import * as CIInternal from "@effect-ci/ci/internal"
import { gitPush } from "./push.ts"

test("a question that arrives on another's open prompt is shown at its own turn, after who answered the first", async t => {
  const root = await mkdtemp(join(tmpdir(), "effect-ci-push-questions-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const url = (step: string) => `https://host.example/runs/run/approvals/${step}`
  const question = (step: string, title: string) => [`⏸ Approval requested: ${title}`, "  Run: https://host.example/runs/run",
    `${CIInternal.pushApprovalMarker}${JSON.stringify({ requestId: step, stepId: step, title, url: url(step), runUrl: "https://host.example/runs/run" })}`]
  const says = [question("ship", "Ship it?"), question("tell", "Tell them?"), ["✓ lint: ran",
    `${CIInternal.pushAnsweredMarker}${JSON.stringify({ url: url("ship"), said: "Approved by ada@example.com: Ship it?" })}`], []]
    .map(lines => lines.map(line => `remote: effect-ci: ${line}\n`).join(""))
  // A stand-in for `git push`: the host's lines, each part well after the one before.
  await writeFile(join(root, "git"), `#!${process.execPath}\nconst says = ${JSON.stringify(says)};\nfor (const part of says) { process.stderr.write(part); await new Promise(done => setTimeout(done, 200)); }\n`, { mode: 0o755 })
  await writeFile(join(root, "package.json"), '{"type":"module"}')
  let shown = ""
  const write = t.mock.method(process.stderr, "write", (text: string) => { shown += text; return true })
  const result = await gitPush(root, { remote: "https://host.example/git/app.git" } as never, ["HEAD"], { ...process.env, PATH: `${root}:${process.env.PATH}` }, true,
    async ({ title }, signal, waited) => {
      shown += `[prompt ${title}${waited ? ", named again" : ""}]`
      await new Promise<void>(done => signal.addEventListener("abort", () => { shown += "[closed]\n"; done() }))
      return undefined
    })
  write.mock.restore()
  assert.equal(shown, `remote: effect-ci: ⏸ Approval requested: Ship it?
remote: effect-ci:   Run: https://host.example/runs/run
[prompt Ship it?]remote: effect-ci: ✓ lint: ran
[closed]
remote: effect-ci: Approved by ada@example.com: Ship it?
[prompt Tell them?, named again][closed]
`)
  assert.deepEqual(result.approvals.map(({ title }) => title), ["Ship it?", "Tell them?"])
  assert.ok(result.lines.includes("⏸ Approval requested: Tell them?"))
})
