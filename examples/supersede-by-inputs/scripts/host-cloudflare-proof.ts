#!/usr/bin/env node
// This example pushed to a deployed effect-ci host with plain `git push`: the host plans it in a
// Container, runs check-a and check-b each in a Container of their own, and supersedes them by
// inputs on the feature branch (its BranchCoordinator).
//
//   1. main, commit 0: the protected branch's run records what each check reads, then lands.
//   2. feature, commit 1 changes a/ and b/: its run starts both checks.
//   3. feature, commit 2 changes only a/, while both checks run: check-a is cancelled in run 1 and
//      runs in run 2; check-b keeps running in run 1, and run 2 takes its result.
//   4. feature, an empty commit: no check runs. Prints how long the push took.
//   5. main, that same commit: it lands, and no check runs again.
//
// Exits 1 when a check ran in step 4 or 5. Signs in as `ci login` did, or with the service token
// `ci setup` wrote to ~/.config/effect-ci/<host>.env.
//   node scripts/host-cloudflare-proof.ts https://<your-host>.<subdomain>.workers.dev
import { execFileSync, spawn } from "node:child_process"
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { parseEnv } from "node:util"
import { hostToken } from "../../../packages/cli/src/git-credential.ts"

const example = fileURLToPath(new URL("..", import.meta.url))
const cli = fileURLToPath(new URL("../../../packages/cli/src/effect-ci.ts", import.meta.url))
if (!process.argv[2]?.startsWith("http")) throw Error("Pass the host's address: node scripts/host-cloudflare-proof.ts https://<your-host>.<subdomain>.workers.dev")
const { origin, hostname } = new URL(process.argv[2])
const saved = join(homedir(), ".config/effect-ci", `${hostname.split(".")[0]}.env`)
const savedCredentials = existsSync(saved) ? parseEnv(readFileSync(saved, "utf8")) : {}
// Only this host's: another account's host may have the same name.
const credentials = savedCredentials.EFFECT_CI_REMOTE_URL && new URL(savedCredentials.EFFECT_CI_REMOTE_URL).origin === origin ? savedCredentials : {}
const token = await hostToken(origin, { env: { ...process.env, ...credentials } })
if (!token) throw Error(`Not signed in to ${origin}. Run: ci login ${origin}`)
const repo = `supersede-host-${Date.now().toString(36)}`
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
for (const path of [".agents", "a", "b", "check.mjs"]) cpSync(join(example, path), join(directory, path), { recursive: true })
const workflow = join(directory, ".agents/ci.ts")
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
  git("commit", "--allow-empty", "-qm", message)
  return git("rev-parse", "HEAD")
}

/** The checks that ran, by push: the host says how each check of a run ended. */
const ran = new Map<string, Array<string>>()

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
    for (const line of complete) {
      const check = /[✓×] (check-[ab]): (?:passed|failed)/.exec(line)?.[1]
      if (check) ran.set(label, [...ran.get(label) ?? [], check])
    }
    for (const line of complete) if (/effect-ci|runs\/|error|rejected/.test(line)) say(`${label} ${line.replace(/^remote:\s*/, "").trim()}`)
  }
  child.stdout.on("data", read)
  child.stderr.on("data", read)
  // A push streams its run until the run ends; one still open after 8 minutes is reported, not awaited.
  const limit = setTimeout(() => { say(`${label} push still open after 8 minutes: stopped`); child.kill() }, 8 * 60_000)
  child.on("close", code => { clearTimeout(limit); resolve(code ?? 1) })
})
const timeline = async (branch: string): Promise<ReadonlyArray<string>> => {
  const response = await fetch(`${origin}/timeline?repo=${repo}&branch=${branch}`, { headers: { "cf-access-token": token } })
  return response.ok ? response.json() as Promise<ReadonlyArray<string>> : []
}

try {
  say(`main ${git("rev-parse", "--short", "HEAD")}: commit 0 to ${origin}/git/${repo}.git`)
  const main = await push("main", "HEAD:refs/heads/main")
  say(`main push exited ${main}`)
  // Steps 4 and 5 look for these same lines: without them here, finding none there would prove nothing.
  if (ran.get("main")?.length !== 2) throw Error(`Expected both checks to run on main, saw: ${ran.get("main")?.join(", ") ?? "none"}`)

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

  // Nothing changed: no check runs, on the branch or landing on main.
  const empty = commit("empty commit", {})
  let reran = false
  for (const [label, branch] of [["empty", "feature"], ["landing", "main"]] as const) {
    const start = Date.now()
    const exit = await push(label, `HEAD:refs/heads/${branch}`)
    const checks = ran.get(label) ?? []
    say(`${label}: ${empty.slice(0, 7)} to ${branch} took ${((Date.now() - start) / 1000).toFixed(1)}s, exited ${exit}, ${checks.length ? `ran ${checks.join(", ")}` : "no check ran"}`)
    if (exit !== 0 || checks.length) reran = true
  }
  if (reran) process.exitCode = 1

  for (const branch of ["main", "feature"]) {
    lines.push("", `${branch} coordinator timeline:`)
    for (const line of await timeline(branch)) lines.push(`  ${line.slice(25)}`)
  }
  console.log(lines.slice(lines.indexOf("")).join("\n"))
  writeFileSync(join(example, "data/host-cloudflare-run.txt"), lines.join("\n") + "\n")
} finally {
  rmSync(directory, { recursive: true, force: true })
}
