import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

const bin = fileURLToPath(new URL("./effect-ci.ts", import.meta.url))

/** `effect-ci push` as a GitHub Actions job runs it, with GitHub's variables. Git is real except `git push`,
 * which records what it was asked to push and fails, as a host that isn't there would. */
const pushIn = (github: Record<string, string>, event: unknown, detached: boolean) => {
  const dir = mkdtempSync(join(tmpdir(), "effect-ci-actions-push-"))
  try {
    const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim()
    mkdirSync(join(dir, "bin")); mkdirSync(join(dir, "home"))
    writeFileSync(join(dir, "bin/git"), `#!/bin/sh\nfor a in "$@"; do [ "$a" = push ] && { printf '%s\\n' "$*" >> "${dir}/pushes"; exit 1; }; done\nexec "${real}" "$@"\n`)
    chmodSync(join(dir, "bin/git"), 0o755)
    const repo = join(dir, "repo")
    execFileSync(real, ["init", "-q", "-b", "main", repo])
    execFileSync(real, ["-c", "user.email=ci@example.com", "-c", "user.name=ci", "commit", "-q", "--allow-empty", "-m", "one"], { cwd: repo })
    if (detached) execFileSync(real, ["checkout", "-q", "--detach"], { cwd: repo })
    writeFileSync(join(dir, "event.json"), JSON.stringify(event))
    const run = spawnSync(process.execPath, [bin, "push"], { cwd: repo, encoding: "utf8", env: {
      HOME: join(dir, "home"), PATH: `${join(dir, "bin")}:${process.env.PATH}`, TMPDIR: tmpdir(),
      EFFECT_CI_REMOTE_URL: "https://host.invalid", CF_ACCESS_CLIENT_ID: "id", CF_ACCESS_CLIENT_SECRET: "secret",
      GITHUB_EVENT_PATH: join(dir, "event.json"), ...github,
    } })
    let pushed: string | undefined
    try { pushed = readFileSync(join(dir, "pushes"), "utf8").trim().split(" ").at(-1) } catch {}
    return { pushed, output: run.stdout + run.stderr }
  } finally { rmSync(dir, { recursive: true, force: true }) }
}

test("in GitHub Actions a pull request pushes as gh/pr-<number> and replaces it; its branch name is never used", () => {
  const { pushed } = pushIn({ GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "pull_request" },
    { pull_request: { number: 7, head: { ref: "main" } } }, true)
  assert.equal(pushed, "+HEAD:refs/heads/gh/pr-7")
})

test("in GitHub Actions a push to main pushes main, never replaced", () => {
  const { pushed } = pushIn({ GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "push", GITHUB_REF_NAME: "main" }, {}, false)
  assert.equal(pushed, "HEAD:refs/heads/main")
})

test("a pull request event without a number pushes nothing", () => {
  for (const event of [{}, { pull_request: { number: "7 main" } }, { pull_request: { number: -1 } }]) {
    const { pushed, output } = pushIn({ GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "pull_request" }, event, true)
    assert.equal(pushed, undefined)
    assert.match(output, /no pull request number/)
  }
})

test("outside GitHub Actions a detached checkout still asks for a branch", () => {
  const { pushed, output } = pushIn({ GITHUB_EVENT_NAME: "pull_request" }, { pull_request: { number: 7 } }, true)
  assert.equal(pushed, undefined)
  assert.match(output, /Check out a branch/)
})
