// Run every example recipe on the Effect CI host and record one result per recipe
// for the expanded task's Hosted result (apps/docs/.cloudflare/state/hosted.json).
//
// main's full tree is pushed once to the host's Git endpoint, then each
// recipe runs from examples/<recipe> (the host's project selection).
//
// Credentials, all from the environment (never argv, Git config or remote URLs):
//   EFFECT_CI_REMOTE_URL, CF_ACCESS_CLIENT_ID, CF_ACCESS_CLIENT_SECRET  (Access service token)
// Without them, the build reuses the published hosted snapshot (or fails with DOCS_HOSTED_REQUIRED).
import { execFileSync, spawnSync } from "node:child_process"
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { mkdir, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { compatibility, environments, exampleFiles } from "../src/compatibility.mjs"
import { hostedConclusion, hostedPath, validateHosted } from "../src/readiness.mjs"

const root = fileURLToPath(new URL("../../..", import.meta.url))
const repo = process.env.DOCS_HOSTED_REPO ?? "effect-ci-recipes"
const concurrency = Number(process.env.DOCS_HOSTED_CONCURRENCY ?? 12)
const timeout = Number(process.env.DOCS_HOSTED_TIMEOUT_MINUTES ?? 15) * 60_000
const published = "https://effect-ci-docs.ericclemmons.workers.dev/hosted.json"

const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim()
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

async function write(snapshot) {
  validateHosted(snapshot)
  await mkdir(dirname(fileURLToPath(hostedPath)), { recursive: true })
  await writeFile(hostedPath, JSON.stringify(snapshot, null, 2))
  const counts = Object.groupBy(snapshot.runs, run => run.conclusion ?? run.status)
  console.log(`Hosted: ${snapshot.runs.length} recipes for ${snapshot.sha.slice(0, 7)} ·`,
    Object.entries(counts).map(([key, runs]) => `${runs.length} ${key}`).join(", "))
}

// The results for 800c3f5 were collected before a run with no steps counted as not run.
// Its stored runs show these recipes ran nothing. Delete once corrected results are published.
const ranNothing = new Set(["conditional-deploy", "customize-container", "d1-migration", "deploy-hook",
  "hitl-deploy", "ordered-deploy", "small-change", "workers-deploy"])
const correct = snapshot => snapshot.sha !== "800c3f5a232900dba07f589bfb277c0323e1dd49" ? snapshot :
  { ...snapshot, runs: snapshot.runs.map(run => ranNothing.has(run.recipe) ? { ...run, conclusion: "skipped" } : run) }

async function reusePublished() {
  try {
    const response = await fetch(published, { redirect: "error", signal: AbortSignal.timeout(15_000) })
    // A build without credentials publishes `null`; that is no snapshot either.
    const snapshot = response.ok ? await response.json() : null
    if (snapshot) return write(correct(snapshot))
    console.log(`Hosted: published snapshot unavailable (${response.ok ? "empty" : response.status}); no hosted evidence`)
  } catch (error) {
    console.log(`Hosted: published snapshot unavailable (${error.message}); no hosted evidence`)
  }
  await mkdir(dirname(fileURLToPath(hostedPath)), { recursive: true })
  await writeFile(hostedPath, "null")
}

// Recipes with an Effect CI workflow whose Hosted cell applies (examples/COVERAGE.md).
function recipes() {
  const hosted = environments.indexOf("Effect CI on Cloudflare")
  const notApplicable = new Set(compatibility(readFileSync(join(root, "examples/COVERAGE.md"), "utf8"), exampleFiles(root))
    .flatMap(group => group.rows).filter(row => !row.cells[hosted]).map(row => row.recipe))
  return readdirSync(join(root, "examples"), { withFileTypes: true })
  .filter(entry => entry.isDirectory() && !notApplicable.has(entry.name) && existsSync(join(root, "examples", entry.name, ".agents/ci.ts")))
  .map(entry => entry.name)
  .filter(name => !process.env.DOCS_HOSTED_RECIPES || process.env.DOCS_HOSTED_RECIPES.split(",").includes(name)).sort()
}

/** main's tree as one deterministic, parentless commit. */
function treeCommit(sha) {
  const stamp = "2026-01-01T00:00:00Z"
  return execFileSync("git", ["commit-tree", git("rev-parse", `${sha}^{tree}`), "-m", `effect-ci docs: ${sha}`], {
    cwd: root, encoding: "utf8",
    env: { ...process.env, GIT_AUTHOR_NAME: "effect-ci docs", GIT_AUTHOR_EMAIL: "docs@effect-ci.invalid",
      GIT_COMMITTER_NAME: "effect-ci docs", GIT_COMMITTER_EMAIL: "docs@effect-ci.invalid",
      GIT_AUTHOR_DATE: stamp, GIT_COMMITTER_DATE: stamp },
  }).trim()
}

async function collect() {
  // A snapshot collected earlier in this job (DOCS_HOSTED_SNAPSHOT) is kept as is.
  if (process.env.DOCS_HOSTED_SNAPSHOT) {
    validateHosted(JSON.parse(readFileSync(new URL(`../${process.env.DOCS_HOSTED_SNAPSHOT}`, import.meta.url), "utf8")))
    return console.log(`Hosted: using ${process.env.DOCS_HOSTED_SNAPSHOT}`)
  }
  const url = process.env.EFFECT_CI_REMOTE_URL?.replace(/\/+$/, "")
  if (!url || !process.env.CF_ACCESS_CLIENT_ID || !process.env.CF_ACCESS_CLIENT_SECRET) {
    if (process.env.DOCS_HOSTED_REQUIRED) throw new Error("EFFECT_CI_REMOTE_URL, CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET are required")
    console.log("Hosted: no host credentials; reusing the published hosted snapshot")
    return reusePublished()
  }
  const headers = { "cf-access-client-id": process.env.CF_ACCESS_CLIENT_ID, "cf-access-client-secret": process.env.CF_ACCESS_CLIENT_SECRET }
  const host = async (path, init = {}) => fetch(`${url}/${path}`, {
    ...init, headers: { ...headers, ...init.headers }, redirect: "manual", signal: AbortSignal.timeout(15_000),
  })
  const answer = await host("capabilities")
  // Access skips /git/*, so Git sends the JWT Access issued for the service token.
  const accessJwt = answer.headers.getSetCookie().map(cookie => /^CF_Authorization=([^;]+)/.exec(cookie)?.[1]).find(Boolean)
  if (!accessJwt) throw new Error("Access returned no CF_Authorization token for the service token")
  const capabilities = await answer.json()
  const namespace = capabilities.artifacts?.namespace
  if (typeof namespace !== "string" || capabilities.projectSelection !== true)
    throw new Error("The host must accept Artifacts pushes and select a project directory")

  // Recipes are workspace members: each runs from examples/<recipe> inside main's
  // full tree, like local and GitHub runs. One parentless commit with fixed dates
  // works from a shallow clone. An internal ref keeps the host's push dispatcher
  // from also running the monorepo's own workflow.
  const sha = process.env.DOCS_READINESS_SHA || git("rev-parse", "HEAD")
  const revision = treeCommit(sha)
  // The host is the Git remote: the Access service token is the only credential.
  // Runs check out the same repository from the host's Artifacts namespace.
  const remote = process.env.DOCS_HOSTED_REMOTE ?? `https://0db135ec469e2f216fcea26426f29755.artifacts.cloudflare.net/git/${namespace}/${repo}.git`
  const push = spawnSync("git", ["push", "--force", "--quiet", `${url}/git/${repo}.git`, `${revision}:refs/effect-ci/docs/main`], {
    cwd: root, stdio: ["ignore", "inherit", "inherit"],
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: `http.${url}/.extraHeader`, GIT_CONFIG_VALUE_0: `cf-access-token: ${accessJwt}` },
  })
  if (push.status !== 0) throw new Error("git push to the host failed")
  const commits = recipes().map(recipe => ({ recipe }))

  const started = Date.now()
  // The run's event stream so far (it stays open while the run waits).
  const pendingApprovals = async instanceId => {
    const response = await fetch(`${url}/runs/${instanceId}/events`, { headers, redirect: "manual",
      signal: AbortSignal.timeout(5_000) }).catch(() => undefined)
    let text = ""
    try { for await (const chunk of response?.body ?? []) text += Buffer.from(chunk).toString("utf8") } catch {}
    return text.split("\n").flatMap(line => {
      try {
        const event = JSON.parse(line)
        if (event.type !== "step_completed" || !event.stepName?.startsWith("approval:request:")) return []
        const output = typeof event.output === "string" ? JSON.parse(event.output) : event.output
        const approval = output?.approval
        return typeof approval?.requestId === "string" && /^runs\/[A-Za-z0-9_-]+\/approvals\/[^/]+$/.test(approval.path ?? "") ? [approval] : []
      } catch { return [] }
    })
  }
  const run = async ({ recipe }) => {
    const result = { recipe, revision }
    const answered = new Set()
    let instanceId
    for (let attempt = 0; attempt < 5 && !instanceId; attempt++) {
      const response = await host("runs", { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ repository: remote, revision, project: { root: `examples/${recipe}` } }) }).catch(() => undefined)
      if (response?.ok) instanceId = (await response.json()).instanceId
      else if ([400, 401, 403].includes(response?.status))
        return { ...result, instanceId: "", status: "failed_to_start", conclusion: "startup_failure", detail: await response.text() }
      else await sleep(1000 * (attempt + 1))
    }
    if (!instanceId) return { ...result, instanceId: "", status: "failed_to_start", conclusion: "startup_failure" }
    Object.assign(result, { instanceId, url: `${url}/runs/${instanceId}` })
    for (;;) {
      const response = await host(`runs/${instanceId}`).catch(() => undefined)
      const body = response?.ok ? await response.json() : undefined
      if (body && ["complete", "errored", "terminated"].includes(body.status)) {
        return { ...result, status: body.status, conclusion: hostedConclusion(body),
          ...(body.error?.message ? { detail: String(body.error.message).slice(-300) } : {}),
          seconds: Math.round((Date.now() - started) / 1000) }
      }
      if (Date.now() - started > timeout) return { ...result, status: body?.status ?? "unknown", conclusion: "timed_out" }
      // A recipe that requests CI.Approval waits on the host, which publishes the
      // request on the run's event stream. These runs are the docs operator's own,
      // so it approves as that Access identity, as GitHub's recipe jobs approve
      // with EFFECT_CI_APPROVAL=approved.
      if (body?.status === "waiting") {
        for (const approval of await pendingApprovals(instanceId)) {
          if (answered.has(approval.requestId)) continue
          const response = await host(approval.path, {
            method: "POST", headers: { "content-type": "application/json", origin: url },
            body: JSON.stringify({ decision: "approved" }) }).catch(() => undefined)
          if (response?.ok) answered.add(approval.requestId)
        }
        if (answered.size) result.approvals = [...answered]
      }
      await sleep(10_000)
    }
  }
  const queue = [...commits], runs = []
  await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, async () => {
    while (queue.length) {
      const next = queue.shift()
      const outcome = await run(next)
      console.log(`  ${outcome.conclusion.padEnd(15)} ${next.recipe}`)
      runs.push(outcome)
    }
  }))
  runs.sort((a, b) => a.recipe.localeCompare(b.recipe))
  await write({ sha, host: url, repo: `${namespace}/${repo}`, revision, fetchedAt: new Date().toISOString(), runs })
}

await collect()
