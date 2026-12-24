import { readFileSync } from "node:fs"
import assert from "node:assert/strict"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { spawnSync } from "node:child_process"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { checkNames, compatibility, environments, exampleFiles } from "../src/compatibility.mjs"
import { root } from "../src/repository.mjs"
import { forward, cellResult, complete, hostedConclusion, hostedResult, validateHosted, loadReadiness, readSnapshot, snapshotPath, validateSnapshot } from "../src/readiness.mjs"

test("the built features page contains the completed snapshot without browser requests", async () => {
  const snapshot = await loadReadiness()
  const html = await readFile(new URL("../dist/examples/features/index.html", import.meta.url), "utf8")
  const names = compatibility(await readFile(new URL("../../../examples/COVERAGE.md", import.meta.url), "utf8"), exampleFiles(root)).flatMap(group => group.rows)
    .flatMap(row => environments.slice(0, 3).flatMap((environment, index) => row.cells[index] ? checkNames(row.recipe, environment) : []))
  const ran = snapshot.check_runs.some(check => check.app.slug === "github-actions" && names.includes(check.name))
  assert.equal(html.includes(`${snapshot.total_count} completed checks`), ran, "the commit is named only when an example ran on it")
  assert.equal(html.includes(`datetime="${snapshot.fetchedAt}"`), ran)
  assert.doesNotMatch(html, /not run on this commit/)
  const shell = html.match(/<details [^>]*data-recipe="system-package"[\s\S]*?<\/details>/)?.[0]
  assert.ok(shell.includes("Run shell commands"))
  const [summary, evidence] = shell.split("</summary>")
  assert.doesNotMatch(summary, /Hosted|Local|On GitHub Actions/)
  for (const label of ["Hosted", "GitHub Actions", "examples/system-package"]) assert.ok(evidence.includes(label), label)
  const hosted = JSON.parse(await readFile(new URL("../.cloudflare/state/hosted.json", import.meta.url), "utf8"))
  const run = hosted?.runs.find(run => run.recipe === "system-package")
  if (run?.conclusion === "success") assert.match(evidence, /<span title="[^"]*: success"[^>]*>\s*🟢 Hosted/, "a host run needs a login, so it is no link")
  if (run) assert.ok(evidence.includes(`datetime="${hosted.fetchedAt}"`), "Hosted results show the date of their run")
  assert.doesNotMatch(html, /⏳|data-pending|data-refresh|\/api\/readiness|Loading checks from main|Refreshes every/)
})

test("each feature expands to compare GitHub Actions and Effect CI side by side", async () => {
  const html = await readFile(new URL("../dist/examples/features/index.html", import.meta.url), "utf8")
  for (const label of ["GitHub Actions", "Effect CI"]) assert.match(html, new RegExp(`class="head-product[^"]*"[^>]*>${label}</span>`), label)
  assert.equal(html.match(/class="head-product"/g)?.length, 2)
  const npm = html.slice(html.indexOf('data-recipe="node-npm"'), html.indexOf("</details>", html.indexOf('data-recipe="node-npm"')))
  assert.match(npm, /<summary/)
  for (const file of ["github.yml", "ci.ts"]) assert.ok(npm.includes(`data-nb-tab-label="${file}"`), file)
  assert.ok(npm.includes("astro-code"), "implementations are highlighted at build time")
})

test("a commit older than the published docs or a denied GitHub read cannot replace the saved snapshot", async () => {
  const before = await readFile(snapshotPath, "utf8")
  const temporary = await mkdtemp(join(tmpdir(), "docs-publication-"))
  const stub = join(temporary, "github.mjs")
  const output = join(temporary, "output")
  const env = { ...process.env, DOCS_READINESS_SHA: "a".repeat(40), GITHUB_TOKEN: "test-only", GITHUB_OUTPUT: output }
  const run = () => spawnSync(process.execPath, ["--import", stub, new URL("./snapshot.mjs", import.meta.url).pathname, "--wait"], { env, encoding: "utf8", timeout: 10_000 })
  try {
    await writeFile(stub, `globalThis.fetch = async url => Response.json(String(url).includes("/compare/") ? {status: "ahead"} : {sha: "${"b".repeat(40)}"});`)
    assert.equal(run().status, 0)
    assert.equal(await readFile(output, "utf8"), "ready=false\n")
    assert.equal(await readFile(snapshotPath, "utf8"), before)
    await writeFile(stub, `globalThis.fetch = async url => String(url).endsWith("readiness.json") ? Response.json({sha: "${"a".repeat(40)}"}) : Response.json({}, {status: 403});`)
    const denied = run()
    assert.notEqual(denied.status, 0)
    assert.match(denied.stderr, /GitHub readiness read failed \(403\)/)
    assert.equal(await readFile(snapshotPath, "utf8"), before)
    assert.equal(await readFile(output, "utf8"), "ready=false\n")
  } finally {
    await rm(temporary, { recursive: true, force: true })
  }
})

test("snapshot collection paginates, rejects pending latest checks and retains failures", async () => {
  const sha = "a".repeat(40)
  const check = (id, status, conclusion) => ({ id, name: "node-npm / github", head_sha: sha, status, conclusion, app: { slug: "github-actions" } })
  const pages = [
    [check(1, "completed", "success"), { ...check(2, "in_progress", null), name: "Publish documentation" }],
    [check(3, "queued", null)],
  ]
  let page = 0
  const read = async path => {
    assert.equal(path, `commits/${sha}/check-runs?filter=latest&per_page=100&page=${page + 1}`)
    return { check_runs: pages[page++], total_count: 3 }
  }
  const pending = await readSnapshot(sha, read)
  assert.equal(page, 2)
  assert.equal(complete(pending), false, "an older pass cannot replace a queued rerun")
  assert.throws(() => validateSnapshot(pending), /complete snapshot/)
  pages[1] = [check(3, "completed", "failure")]
  page = 0
  const finished = validateSnapshot(await readSnapshot(sha, read))
  assert.equal(complete(finished), true, "publication does not require all green")
  const cell = cellResult(finished, ["node-npm / github"], "github-actions")
  assert.equal(cell.passing, false)
  assert.equal(cell.failing, true)
  assert.equal(cell.state, "node-npm / github: failure")
  assert.equal(cell.href, "https://github.com/ericclemmons/effect-ci/runs/3")
  const missing = cellResult(finished, ["absent"], "effect-ci")
  assert.equal(missing.passing, false)
  assert.equal(missing.failing, false)
  for (const conclusion of ["skipped", "cancelled", "neutral", null]) {
    const inconclusive = cellResult({ ...finished, check_runs: [check(4, "completed", conclusion)] }, ["node-npm / github"], "github-actions")
    assert.equal(inconclusive.passing, false)
    assert.equal(inconclusive.failing, false)
  }
  const passed = cellResult({ ...finished, check_runs: [check(5, "completed", "success")] }, ["node-npm / github"], "github-actions")
  assert.equal(passed.passing, true)
  assert.equal(passed.failing, false)
  assert.equal(missing.state, "not run on this commit")
  assert.throws(() => validateSnapshot({ ...finished, sha: "b".repeat(40) }), /complete snapshot/)
  assert.equal(complete({ check_runs: [] }), false)
})

test("hosted cells come from host runs and never hide a missing or failed run", () => {
  const run = (recipe, conclusion) => ({ recipe, conclusion, instanceId: `artifacts-r-${recipe}` })
  const hosted = validateHosted({ sha: "a".repeat(40), fetchedAt: new Date().toISOString(),
    runs: [run("node-npm", "success"), run("retry", "failure"), run("matrix", "timed_out")] })
  assert.deepEqual(hostedResult(hosted, "node-npm"), { reported: true, passing: true, failing: false, state: "artifacts-r-node-npm: success" })
  for (const recipe of ["retry", "matrix"]) assert.equal(hostedResult(hosted, recipe).failing, true, recipe)
  const absent = hostedResult(hosted, "workspace")
  assert.equal(absent.reported || absent.passing || absent.failing, false)
  assert.equal(absent.state, "not run on the host")
  assert.equal(hostedResult(validateHosted(null), "node-npm").state, "not run (no hosted results)")
  assert.throws(() => validateHosted({ sha: "short", runs: [] }), /Invalid hosted snapshot/)
})

test("a hosted run that ran no step is not run, never a pass", () => {
  const conclude = (...statuses) => hostedConclusion({ status: "complete", output: { nodes: [{ id: "checkout", status: "complete" },
    ...statuses.map((status, index) => ({ id: `step ${index}`, status }))] } })
  assert.equal(conclude(), "skipped")
  assert.equal(conclude("skipped", "skipped"), "skipped")
  assert.equal(conclude("complete", "skipped"), "success")
  assert.equal(conclude("reused"), "success")
  assert.equal(conclude("complete", "failed"), "failure")
  assert.equal(hostedConclusion({ status: "complete" }), "skipped")
  assert.equal(hostedConclusion({ status: "errored" }), "failure")
  const cell = hostedResult({ sha: "a".repeat(40), runs: [{ recipe: "retry", conclusion: "skipped", instanceId: "r" }] }, "retry")
  assert.equal(cell.reported || cell.passing || cell.failing, false)
  assert.match(cell.state, /^not run/)
})

test("docs only move forward, from one queue", () => {
  for (const status of ["ahead", "identical"]) assert.ok(forward(status), status)
  for (const status of ["behind", "diverged", undefined]) assert.ok(!forward(status), String(status))
  const workflow = readFileSync(new URL("../../../.github/workflows/docs.yml", import.meta.url), "utf8")
  // The check and the deploy are only atomic while every publish shares one queue.
  assert.match(workflow, /group: docs-publish\n\s+cancel-in-progress: false/)
  assert.match(workflow, /--verify-current\n\s+- name: Publish static documentation/)
})

test("a publish that keeps old readiness results is ordered by its own commit, not theirs", async () => {
  const temporary = await mkdtemp(join(tmpdir(), "docs-forward-"))
  const stub = join(temporary, "github.mjs")
  const [old, live, next] = ["a", "b", "c"].map(letter => letter.repeat(40))
  const verify = async (commit, status, liveFiles) => {
    await writeFile(stub, `const files = ${JSON.stringify(liveFiles)}; globalThis.fetch = async url => {
      const { hostname, pathname } = new URL(url)
      if (hostname === "api.github.com") return pathname.endsWith("compare/${live}...${commit}") ? Response.json({ status: "${status}" }) : new Response("", { status: 500 })
      const file = files[pathname.slice(1)]
      return file ? Response.json(file) : new Response("", { status: 404 })
    }`)
    return spawnSync(process.execPath, ["--import", stub, new URL("./snapshot.mjs", import.meta.url).pathname, "--verify-current"],
      { env: { ...process.env, DOCS_COMMIT: commit, GITHUB_TOKEN: "test-only" }, encoding: "utf8", timeout: 10_000 }).status
  }
  try {
    const files = { "commit.json": { sha: live }, "readiness.json": { sha: old } }
    assert.equal(await verify(next, "ahead", files), 0)
    assert.equal(await verify(live, "identical", files), 0)
    assert.notEqual(await verify(old, "behind", files), 0, "older than commit.json, though equal to readiness.json")
    assert.equal(await verify(next, "ahead", { "readiness.json": { sha: live } }), 0, "docs published before commit.json")
    assert.notEqual(await verify(next, "ahead", {}), 0, "an unreadable live commit fails closed")
  } finally {
    await rm(temporary, { recursive: true, force: true })
  }
})
