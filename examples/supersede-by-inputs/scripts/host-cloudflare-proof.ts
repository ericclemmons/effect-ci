#!/usr/bin/env node
// This example pushed to a deployed effect-ci host with plain `git push`: the host plans it in a
// Container, runs check-a and check-b each in a Container of their own, and supersedes them by
// inputs on the feature branch (its BranchCoordinator).
//
//   1. main, commit 0: the protected branch's run records what each check reads, then lands.
//   2. feature, commit 1 changes a/ and b/: its run starts both checks.
//   3. feature, commit 2 changes only a/, while both checks run: check-a is cancelled in run 1 and
//      runs in run 2; check-b keeps running in run 1, and run 2 takes its result.
//
// Uses the agent credentials `effect-ci setup` (or the host deploy) wrote to
// ~/.config/effect-ci/<host>.env. Refuses any host but the personal account's.
//   node scripts/host-cloudflare-proof.ts effect-ci-checks
import { execFileSync, spawn } from "node:child_process"
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

const example = fileURLToPath(new URL("..", import.meta.url))
const cli = fileURLToPath(new URL("../../../packages/cli/src/effect-ci.ts", import.meta.url))
const host = process.argv[2] ?? "effect-ci-checks"
const credentials = Object.fromEntries(readFileSync(join(homedir(), ".config/effect-ci", `${host}.env`), "utf8")
  .split("\n").filter(line => line.includes("=")).map(line => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]))
const origin = new URL(credentials.EFFECT_CI_REMOTE_URL!).origin
if (!origin.endsWith(".ericclemmons.workers.dev")) throw Error(`Refusing ${origin}: this proof runs on *.ericclemmons.workers.dev`)
const repo = `supersede-host-${Date.now().toString(36)}`
const access = { "cf-access-client-id": credentials.CF_ACCESS_CLIENT_ID!, "cf-access-client-secret": credentials.CF_ACCESS_CLIENT_SECRET! }
const started = Date.now()
const lines: Array<string> = []
const say = (line: string) => {
  const stamped = `${String(Math.round((Date.now() - started) / 1000)).padStart(4)}s ${line}`
  lines.push(stamped)
  console.log(stamped)
}

// A fresh checkout of the example, as its own Git repository. Each check runs for 60 seconds,
// long enough to push the next commit while it runs.
const directory = mkdtempSync(join(tmpdir(), "effect-ci-supersede-host-cf-"))
for (const path of [".cloudflare", "a", "b", "check.mjs"]) cpSync(join(example, path), join(directory, path), { recursive: true })
const workflow = join(directory, ".cloudflare/ci/workflow.ts")
writeFileSync(workflow, readFileSync(workflow, "utf8").replaceAll('"node check.mjs', '"CHECK_SECONDS=60 node check.mjs'))
const git = (...args: Array<string>) => execFileSync("git", args, { cwd: directory, encoding: "utf8" }).trim()
git("init", "-q", "-b", "main")
git("config", "user.email", "ci@example.com")
git("config", "user.name", "CI")
git("add", "-A")
git("commit", "-qm", "commit 0")
const commit = (message: string, changes: Record<string, string>) => {
  for (const [path, text] of Object.entries(changes)) writeFileSync(join(directory, path), text)
  git("add", "-A")
  git("commit", "-qm", message)
  return git("rev-parse", "HEAD")
}

/** `git push` to the host, signed in by effect-ci's credential helper. The host streams the run back. */
const push = (label: string, refspec: string) => new Promise<number>(resolve => {
  const child = spawn("git", ["-c", "credential.helper=", "-c", `credential.helper=!${JSON.stringify(process.execPath)} ${JSON.stringify(cli)} git-credential`,
    "push", `${origin}/git/${repo}.git`, refspec], {
    cwd: directory, env: { ...process.env, ...credentials, GIT_TERMINAL_PROMPT: "0" }, stdio: ["ignore", "pipe", "pipe"] })
  let buffered = ""
  const read = (chunk: Buffer) => {
    buffered += chunk.toString()
    const complete = buffered.split(/\r?\n|\r/)
    buffered = complete.pop()!
    for (const line of complete) if (/effect-ci|runs\/|error|rejected/.test(line)) say(`${label} ${line.replace(/^remote:\s*/, "").trim()}`)
  }
  child.stdout.on("data", read)
  child.stderr.on("data", read)
  // A push streams its run until the run ends; one still open after 8 minutes is reported, not awaited.
  const limit = setTimeout(() => { say(`${label} push still open after 8 minutes: stopped`); child.kill() }, 8 * 60_000)
  child.on("close", code => { clearTimeout(limit); resolve(code ?? 1) })
})
const timeline = async (branch: string): Promise<ReadonlyArray<string>> => {
  const response = await fetch(`${origin}/timeline?repo=${repo}&branch=${branch}`, { headers: access })
  return response.ok ? response.json() as Promise<ReadonlyArray<string>> : []
}

try {
  say(`main ${git("rev-parse", "--short", "HEAD")}: commit 0 to ${origin}/git/${repo}.git`)
  const main = await push("main", "HEAD:refs/heads/main")
  say(`main push exited ${main}`)

  git("checkout", "-q", "-b", "feature")
  const commit1 = commit("commit 1", { "a/input.txt": "a1\n", "b/input.txt": "b1\n" })
  say(`feature ${commit1.slice(0, 7)}: commit 1 changes a/ and b/`)
  const first = push("feature#1", "HEAD:refs/heads/feature")
  // Push commit 2 once both checks of run 1 are running.
  while ((await timeline("feature")).filter(line => line.includes(commit1.slice(0, 7)) && line.includes(": running on")).length < 2)
    await new Promise(resolve => setTimeout(resolve, 2000))
  const commit2 = commit("commit 2", { "a/input.txt": "a2\n" })
  say(`feature ${commit2.slice(0, 7)}: commit 2 changes only a/`)
  const second = push("feature#2", "HEAD:refs/heads/feature")
  say(`feature pushes exited ${await first}, ${await second}`)

  for (const branch of ["main", "feature"]) {
    lines.push("", `${branch} coordinator timeline:`)
    for (const line of await timeline(branch)) lines.push(`  ${line.slice(25)}`)
  }
  console.log(lines.slice(lines.indexOf("")).join("\n"))
  writeFileSync(join(example, "data/host-cloudflare-run.txt"), lines.join("\n") + "\n")
} finally {
  rmSync(directory, { recursive: true, force: true })
}
