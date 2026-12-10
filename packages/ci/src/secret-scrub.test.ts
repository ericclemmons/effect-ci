import assert from "node:assert/strict"
import { mkdtempSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import * as CI from "./index.ts"

test("CI.secret keeps its variable from commands and scrubs its value from their output", async () => {
  const value = "secret-scrub-canary-7f3a"
  const out = join(mkdtempSync(join(tmpdir(), "scrub-")), "env.txt")
  process.env.SCRUB_TEST_TOKEN = value
  process.env.SCRUB_TEST_PLAIN = "not-a-secret"
  // The same value reaching a command another way, e.g. a tool's config file.
  process.env.SCRUB_TEST_COPY = value
  const probe = CI.action<void>("probe", () => function* () {
    yield* CI.secret("SCRUB_TEST_TOKEN")
    const source = yield* CI.Source
    const workspace = yield* source.checkout
    yield* workspace.exec(`printf '%s|%s' "\${SCRUB_TEST_TOKEN-unset}" "$SCRUB_TEST_PLAIN" > '${out}'`)
    yield* workspace.exec(`printf 'leak:%s' "$SCRUB_TEST_COPY"; printf 'err:%s' "$SCRUB_TEST_COPY" >&2; exit 3`)
  })
  await assert.rejects(CI.runPromise(CI.workflow("scrub", () => probe()), { output: "silent" }), (error: unknown) => {
    const output = (error as CI.CommandError).output
    assert.equal(output?.stdout, "leak:[redacted]")
    assert.equal(output?.stderr, "err:[redacted]")
    return true
  })
  assert.equal(readFileSync(out, "utf8"), "unset|not-a-secret")
  assert.equal(CI.scrubSecrets(`x${value}y`), "x[redacted]y")
  // The CLI process itself keeps it, for CI.secret.
  assert.equal(process.env.SCRUB_TEST_TOKEN, value)
})
