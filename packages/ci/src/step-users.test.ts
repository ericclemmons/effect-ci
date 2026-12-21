// The law of step users, in real Linux (a node:24 container with no_new_privs, as on a host): a step's
// commands cannot read the CLI's environment, nor another step's commands', through
// /proc/<pid>/environ. A step's command holds only what CI.env handed it.
//
// Two concurrent steps run in one CLI that was granted LP_CANARY and LP_OTHER:
// `holder` takes LP_CANARY with CI.env and keeps it in its command's environment
// while it scans every process for LP_OTHER; `sibling` scans every process for
// LP_CANARY. Run once through the root daemon (the law), and once without it (the
// control: the same scan finds the CLI's environment, so the probe can see). As on a
// host, the container has no_new_privs: root starts the daemon (the host's start
// command) and the CLI runs as node; nothing gains privileges, and sudo cannot.
import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { stepUsersDaemon } from "./step-users.ts"

const image = "node:24-trixie-slim"
const docker = spawnSync("docker", ["image", "inspect", image], { stdio: "ignore", timeout: 20_000 }).status === 0

const scan = (name: string, out: string) =>
  `end=$(($(date +%s)+4)); while [ $(date +%s) -lt $end ]; do for f in /proc/[0-9]*/environ; do ` +
  `tr '\\\\0' '\\\\n' < "$f" 2>/dev/null | grep -q '^${name}=' && echo "$f" >> ${out}; done; sleep 0.1; done; touch ${out}; id -u >> /workspace/uids`

const law = `import * as CI from "../src/index.ts"
import * as Effect from "effect/Effect"
const checkout = CI.step("checkout", function* () { return yield* (yield* CI.Source).checkout() })
const holder = CI.step("holder", function* () {
  const workspace = yield* checkout
  yield* CI.env("LP_CANARY")
  return yield* workspace.exec(\`test -n "$LP_CANARY" && test -z "\\\${LP_OTHER+x}"; ${scan("LP_OTHER", "/workspace/holder")}\`)
})
const sibling = CI.step("sibling", function* () {
  const workspace = yield* checkout
  return yield* workspace.exec(\`test -z "\\\${LP_CANARY+x}"; ${scan("LP_CANARY", "/workspace/sibling")}\`)
})
await CI.runPromise(CI.workflow("law", () => CI.all([holder, sibling])), { output: "silent", ci: true,
  source: { checkout: Effect.sync(() => CI.Workspace.local("/workspace")) } })
`

// A step that runs sudo fails (no_new_privs, and no sudoers for a step), and says to use CI.image.
const sudoLaw = `import * as CI from "../src/index.ts"
import * as Effect from "effect/Effect"
import { writeFileSync } from "node:fs"
const denied = CI.step("denied", function* () {
  const workspace = yield* (yield* CI.Source).checkout()
  return yield* workspace.exec("sudo apt-get update")
})
const failure = await CI.runPromise(CI.workflow("no-sudo", () => denied), { output: "silent", ci: true,
  source: { checkout: Effect.sync(() => CI.Workspace.local("/workspace")) } }).then(() => "passed", error => JSON.stringify(error))
writeFileSync("/workspace/denied", failure)
`

// Steps and the CLI share files as the image user would, whatever modes a tool chose. node's
// 0700 cache holds a 0600 file (a package manager's cache); `install`, its own uid, reads it
// and writes a dependency with 0700 and 0600 modes; `build`, another uid, and then the CLI
// (node, as when it plans .agents/ci.ts) both import it.
const shareLaw = `import * as CI from "../src/index.ts"
import * as Effect from "effect/Effect"
import { writeFileSync } from "node:fs"
const checkout = CI.step("checkout", function* () { return yield* (yield* CI.Source).checkout() })
const install = CI.step("install", function* () {
  const workspace = yield* checkout
  yield* workspace.exec("cat /home/node/.cache/tool/store >/dev/null && mkdir -m 700 -p node_modules/dep && " +
    "printf 'export default 42\\\\n' > node_modules/dep/index.js && chmod 600 node_modules/dep/index.js")
  return workspace
})
const build = CI.step("build", function* () {
  const workspace = yield* install
  return yield* workspace.exec("node -e 'import(\\"/workspace/node_modules/dep/index.js\\").then(m => process.exit(m.default === 42 ? 0 : 1))'")
})
const result = await CI.runPromise(CI.workflow("share", () => build), { output: "silent", ci: true,
  source: { checkout: Effect.sync(() => CI.Workspace.local("/workspace")) } })
  .then(async () => String((await import("/workspace/node_modules/dep/index.js")).default), error => JSON.stringify(error))
writeFileSync("/workspace/shared", result)
`

const inContainer = `set -eu
printf '#!/bin/sh\\necho "sudo: The \\\\"no new privileges\\\\" flag is set, which prevents sudo from running as root." >&2\\nexit 1\\n' > /usr/local/bin/sudo
chmod 755 /usr/local/bin/sudo
mkdir -p /workspace && chown node:node /workspace && cd /workspace
node /law/daemon.mjs /run/effect-ci-steps/spawner > /tmp/daemon.log 2>&1 &
for i in $(seq 1 100); do [ -S /run/effect-ci-steps/spawner ] && break; sleep 0.1; done
cli() { setpriv --reuid=node --regid=node --clear-groups env HOME=/home/node LP_CANARY=lp-canary-law LP_OTHER=lp-other-law EFFECT_CI_ENV=LP_CANARY,LP_OTHER "$@" node /repo/packages/ci/$LAW/law.ts; }
report() { echo "{\\"cli\\":\\"$1\\",\\"holder\\":\\"$(cat holder | tr '\\n' ' ')\\",\\"sibling\\":\\"$(cat sibling | tr '\\n' ' ')\\",\\"uids\\":\\"$(sort -u uids | tr '\\n' ' ')\\",\\"noNewPrivs\\":\\"$(grep NoNewPrivs /proc/self/status | tr -dc 0-9)\\"}"; rm -f holder sibling uids; }
cli EFFECT_CI_STEP_SPAWNER=/run/effect-ci-steps/spawner
report daemon
cli
report control
setpriv --reuid=node --regid=node --clear-groups env HOME=/home/node EFFECT_CI_STEP_SPAWNER=/run/effect-ci-steps/spawner node /repo/packages/ci/$LAW/sudo.ts
echo "{\\"hint\\":\\"$(grep -c 'Install system packages with CI.image' denied || true)\\"}"
setpriv --reuid=node --regid=node --clear-groups sh -c 'umask 077; mkdir -p /home/node/.cache/tool && echo cached > /home/node/.cache/tool/store'
setpriv --reuid=node --regid=node --clear-groups sh -c 'umask 002; cd /workspace && env HOME=/home/node EFFECT_CI_STEP_SPAWNER=/run/effect-ci-steps/spawner node /repo/packages/ci/$LAW/share.ts'
grep -qx 42 shared || cat shared >&2
echo "{\\"shared\\":\\"$(grep -qx 42 shared && echo 42 || echo failed)\\"}"
`

test("a step's commands cannot read the CLI's or another step's environment through /proc", { skip: !docker && `needs Docker and ${image}`, timeout: 180_000 }, () => {
  const repo = fileURLToPath(new URL("../../..", import.meta.url))
  const lawDirectory = mkdtempSync(join(fileURLToPath(new URL("..", import.meta.url)), ".step-users-law-"))
  try {
    writeFileSync(join(lawDirectory, "law.ts"), law)
    writeFileSync(join(lawDirectory, "daemon.mjs"), stepUsersDaemon)
    writeFileSync(join(lawDirectory, "sudo.ts"), sudoLaw)
    writeFileSync(join(lawDirectory, "share.ts"), shareLaw)
    const output = execFileSync("docker", ["run", "--rm", "-v", `${repo}:/repo:ro`, "-v", `${lawDirectory}:/law:ro`,
      "-e", `LAW=${lawDirectory.split("/").at(-1)}`, "--security-opt", "no-new-privileges", image, "sh", "-c", inContainer], { encoding: "utf8", timeout: 180_000 })
    const [isolated, control, sudo, shared] = output.trim().split("\n").map(line => JSON.parse(line) as Record<string, string>)
    // The control: without the daemon, the sibling's scan finds LP_CANARY (the CLI's environment).
    assert.notEqual(control!.sibling.trim(), "", "the probe sees a shared-uid CLI's environment")
    assert.equal(isolated!.noNewPrivs, "1", "as on a host: no_new_privs")
    // The law: through the daemon, no step reads what it was not handed.
    assert.equal(isolated!.sibling.trim(), "", "the sibling read LP_CANARY from another process")
    assert.equal(isolated!.holder.trim(), "", "the holder read the CLI's LP_OTHER")
    const uids = isolated!.uids.trim().split(" ").map(Number)
    assert.equal(uids.length, 2, "each step its own uid")
    assert.ok(uids.every(uid => uid >= 20000), String(uids))
    // sudo fails on a host; the failure says to install system packages with CI.image.
    assert.equal(sudo!.hint, "1", "a step's failed sudo names CI.image")
    // Steps and the CLI share what each wrote, as the image user would.
    assert.equal(shared!.shared, "42", "install read node's 0700 cache; build and the CLI imported install's 0600 file")
  } finally { rmSync(lawDirectory, { recursive: true, force: true }) }
})
