// `ci feedback send` as an agent runs it: nothing goes out without --yes; with it, a signed-in gh opens the issue, and
// without gh the person gets GitHub's new-issue page filled in. gh is a stand-in.
import assert from "node:assert/strict"
import test from "node:test"
import { runFeedback } from "./feedback.ts"

const paperCut = ["send", "--title", "ci push hides which check failed", "--command", "push", "--actual", "CI_PUSH_FAILED: no check named", "--impact", "friction"]

test("without --yes it only shows the issue and asks for the person's yes", async () => {
  const lines: string[] = [], called: string[][] = []
  await runFeedback(paperCut, "json", { log: line => lines.push(line), gh: args => (called.push([...args]), { status: 0, stdout: "", stderr: "" }) })
  const out = JSON.parse(lines.join(""))
  assert.equal(out.sent, false)
  assert.match(out.next, /--yes/)
  assert.match(out.body, /### What happened\n\nCI_PUSH_FAILED: no check named/)
  assert.deepEqual(called, [])
})

test("with --yes a signed-in gh opens the issue", async () => {
  const lines: string[] = [], called: Array<{ args: string[]; input?: string }> = []
  await runFeedback([...paperCut, "--yes"], "json", { log: line => lines.push(line), agent: "claude-code",
    gh: (args, input) => (called.push({ args: [...args], ...(input ? { input } : {}) }),
      { status: 0, stdout: args[0] === "issue" ? "https://github.com/ericclemmons/effect-ci/issues/7\n" : "", stderr: "" }) })
  assert.equal(JSON.parse(lines.join("")).url, "https://github.com/ericclemmons/effect-ci/issues/7")
  assert.deepEqual(called[1]?.args.slice(0, 4), ["issue", "create", "--repo", "ericclemmons/effect-ci"])
  assert.match(called[1]?.input ?? "", /\| Agent \| claude-code \|/)
})

test("without gh the person gets the new-issue page filled in", async () => {
  const lines: string[] = [], opened: string[] = []
  await runFeedback([...paperCut, "--yes"], "json", { log: line => lines.push(line), open: url => opened.push(url), gh: () => ({ status: null, stdout: "", stderr: "" }) })
  const url = new URL(JSON.parse(lines.join("")).url)
  assert.equal(url.pathname, "/ericclemmons/effect-ci/issues/new")
  assert.equal(url.searchParams.get("title"), "ci push hides which check failed")
  assert.deepEqual(opened, [url.href])
})
