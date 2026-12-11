#!/usr/bin/env node
// Runs this example on Cloudflare (the Worker in alchemy.run.ts), the way a bench Worker would:
//
//   1. main, commit 0: a run on the protected branch records what each check reads.
//   2. feature, commit 1 changes a/ and b/: its run starts both checks.
//   3. feature, commit 2 changes only a/, while both checks run: its run hands commit 2 to the
//      branch. check-a (read a/) is cancelled in run 1 and runs in run 2; check-b (read b/)
//      keeps running in run 1, and run 2 takes its result.
//
// Prints each run's outcome and the branch coordinator's timeline, and writes them to
// data/cloudflare-run.txt. Uses the `cf` login; refuses any account but the personal one.
//   node scripts/cloudflare-proof.ts
//   node scripts/cloudflare-proof.ts report <run0> <run1> <run2> <branch>   # report on earlier runs
import { execFileSync } from "node:child_process"
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { cloudflareLogin } from "../../../apps/effect-ci/cloudflare-login.ts"

const example = fileURLToPath(new URL("..", import.meta.url))
const workflowName = "effect-ci-supersede"
const namespace = "effect-ci-supersede"
const repoName = "supersede-by-inputs"
const personalSubdomain = "ericclemmons"

let login = await cloudflareLogin()
/** The Cloudflare API. A read that fails authentication logs in again (cf's OAuth tokens expire) and retries. */
const cf = async <T = any>(method: string, route: string, body?: unknown, attempt = 1): Promise<T> => {
  const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${login.accountId}${route}`, {
    method, headers: { authorization: `Bearer ${login.token}`, "content-type": "application/json" },
    ...(body ? { body: JSON.stringify(body) } : {}),
  })
  const json = await response.json() as { success: boolean; result: T; errors: unknown }
  if (!json.success && method === "GET" && attempt < 5 && /authentic|10000|10105/.test(JSON.stringify(json.errors))) {
    await new Promise(resolve => setTimeout(resolve, 3000))
    login = await cloudflareLogin()
    return cf(method, route, body, attempt + 1)
  }
  if (!json.success) throw Error(`Cloudflare API ${method} ${route}: ${JSON.stringify(json.errors)}`)
  return json.result
}
const subdomain = (await cf<{ subdomain: string }>("GET", "/workers/subdomain")).subdomain
if (subdomain !== personalSubdomain) throw Error(`Refusing account ${login.accountId} (*.${subdomain}.workers.dev): this proof runs on *.${personalSubdomain}`)
const worker = `https://${workflowName}.${subdomain}.workers.dev`

const repo = await cf<{ remote: string }>("GET", `/artifacts/namespaces/${namespace}/repos/${repoName}`)
  .catch(() => cf<{ remote: string }>("POST", `/artifacts/namespaces/${namespace}/repos`, { name: repoName }))
const remote = repo.remote

// A fresh checkout of the example, as its own Git repository.
const directory = mkdtempSync(join(tmpdir(), "effect-ci-supersede-cf-"))
for (const path of [".cloudflare", "a", "b", "check.mjs"]) cpSync(join(example, path), join(directory, path), { recursive: true })
const git = (...args: string[]) => execFileSync("git", args, { cwd: directory, encoding: "utf8" }).trim()
git("init", "-q", "-b", "main")
git("config", "user.email", "ci@example.com")
git("config", "user.name", "CI")
git("add", "-A")
git("commit", "-qm", "commit 0")
const commit = (message: string, changes: Record<string, string>) => {
  for (const [path, text] of Object.entries(changes)) writeFileSync(join(directory, path), `${text}\n`)
  git("commit", "-qam", message)
  return git("rev-parse", "HEAD")
}
const push = async (branch: string) => {
  const token = await cf<{ plaintext: string }>("POST", `/artifacts/namespaces/${namespace}/tokens`, { repo: repoName, scope: "write", ttl: 600 })
  execFileSync("git", ["-c", `http.extraHeader=Authorization: Bearer ${token.plaintext}`, "push", "-q", "--force", remote, `HEAD:refs/heads/${branch}`],
    { cwd: directory, stdio: ["ignore", "inherit", "inherit"] })
}

interface Instance { readonly status: string; readonly error?: unknown; readonly steps: ReadonlyArray<{ readonly name: string; readonly end: string | null; readonly success?: boolean; readonly output?: unknown; readonly error?: unknown }> }
const stamp = Date.now().toString(36)
/** A run for `revision` on `branch`: what a bench Worker starts for each pushed commit. */
const start = async (branch: string, revision: string) => {
  const id = `supersede-${revision.slice(0, 7)}-${stamp}`
  await cf("POST", `/workflows/${workflowName}/instances`, {
    instance_id: id, params: { repository: remote, revision, event: { type: "push", ref: `refs/heads/${branch}`, payload: {} } },
  })
  console.log(`run ${id}: ${branch} at ${revision.slice(0, 7)}`)
  return id
}
const instance = (id: string) => cf<Instance>("GET", `/workflows/${workflowName}/instances/${id}`)
const finished = async (id: string) => {
  for (;;) {
    const run = await instance(id).catch(() => undefined)
    if (run && ["complete", "errored", "terminated"].includes(run.status)) return run
    await new Promise(resolve => setTimeout(resolve, 5000))
  }
}
/** The branch coordinator's timeline; empty while the Worker can't be reached. */
const timeline = async (branch: string): Promise<ReadonlyArray<string>> => {
  try {
    const response = await fetch(`${worker}/timeline?${new URLSearchParams({ repository: remote, branch })}`)
    return response.ok ? await response.json() as ReadonlyArray<string> : []
  } catch { return [] }
}
const sleep = (seconds: number) => new Promise(resolve => setTimeout(resolve, seconds * 1000))

/** Each run's outcome and its checks' results, then the branch's timeline. */
const report = async (runs: ReadonlyArray<readonly [id: string, label: string]>, branch: string) => {
  const lines = [`Worker: ${worker}`, `Repository: ${remote}`, ""]
  for (const [id, label] of runs) {
    const run = await instance(id)
    lines.push(`${id} (${label}): ${run.status}`)
    for (const step of run.steps.filter(step => step.name.startsWith("command:"))) {
      const result = step.success === false ? run.error : step.output
      lines.push(`  ${step.name} ${step.success === false ? "failed" : "passed"}: ${JSON.stringify(result ?? null).slice(0, 300)}`)
    }
  }
  lines.push("", `Timeline of ${branch}:`, ...(await timeline(branch)).map(line => `  ${line}`))
  const text = lines.join("\n")
  console.log(`\n${text}`)
  writeFileSync(join(example, "data", "cloudflare-run.txt"), `${text}\n`)
}

try {
  // Report on runs already made: node scripts/cloudflare-proof.ts report <run0> <run1> <run2> <branch>
  if (process.argv[2] === "report") {
    const [run0, run1, run2, branch] = process.argv.slice(3) as [string, string, string, string]
    await report([[run0, "main, commit 0"], [run1, `${branch}, commit 1`], [run2, `${branch}, commit 2`]], branch)
    process.exit(0)
  }

  // 1. The protected branch: each check's first trace.
  await push("main")
  const run0 = await start("main", git("rev-parse", "HEAD"))
  console.log(`  ${(await finished(run0)).status}`)

  // 2. A feature branch: commit 1 changes both folders.
  const branch = `feature-${stamp}`
  git("checkout", "-qb", branch)
  const first = commit("commit 1", { "a/input.txt": "two", "b/input.txt": "two" })
  await push(branch)
  const run1 = await start(branch, first)
  for (;;) {
    const lines = await timeline(branch)
    if (["check-a", "check-b"].every(check => lines.some(line => line.includes(`${first.slice(0, 7)} [${check}]`) && line.includes("running on")))) break
    await sleep(2)
  }
  // Both checks are running (CHECK_SECONDS=90 in the image): give their Containers time to start the command.
  await sleep(20)

  // 3. Commit 2 changes only a/, while both checks run.
  const second = commit("commit 2", { "a/input.txt": "three" })
  await push(branch)
  const run2 = await start(branch, second)
  await Promise.all([finished(run1), finished(run2)])
  await report([[run0, "main, commit 0"], [run1, `${branch}, commit 1`], [run2, `${branch}, commit 2`]], branch)
} finally {
  rmSync(directory, { force: true, recursive: true })
}
