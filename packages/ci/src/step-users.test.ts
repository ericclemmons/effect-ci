// The law of step users, in real Linux (a node:24 container, as on a host): a step's
// commands cannot read the CLI's environment, nor another step's commands', through
// /proc/<pid>/environ. A step's command holds only what CI.env handed it.
//
// Two concurrent steps run in one CLI that was granted LP_CANARY and LP_OTHER:
// `holder` takes LP_CANARY with CI.env and keeps it in its command's environment
// while it scans every process for LP_OTHER; `sibling` scans every process for
// LP_CANARY. Run once under the launcher (the law), and once without it (the
// control: the same scan finds the CLI's environment, so the probe can see).
import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { stepUsersLauncher } from "./step-users.ts"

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

// A step with { sudo: true } runs as the image user, with its sudo; one without fails with the hint.
const sudoLaw = `import * as CI from "../src/index.ts"
import * as Effect from "effect/Effect"
import { writeFileSync } from "node:fs"
const checkout = CI.step("checkout", function* () { return yield* (yield* CI.Source).checkout() })
const privileged = CI.step("privileged", function* () {
  const workspace = yield* checkout
  return yield* workspace.exec("sudo -n id -u > /workspace/privileged")
}, { sudo: true })
const denied = CI.step("denied", function* () {
  const workspace = yield* checkout
  return yield* workspace.exec("sudo -n true")
})
await CI.runPromise(CI.workflow("sudo", () => privileged), { output: "silent", ci: true,
  source: { checkout: Effect.sync(() => CI.Workspace.local("/workspace")) } })
const failure = await CI.runPromise(CI.workflow("no-sudo", () => denied), { output: "silent", ci: true,
  source: { checkout: Effect.sync(() => CI.Workspace.local("/workspace")) } }).then(() => "passed", error => JSON.stringify(error) + String(error))
writeFileSync("/workspace/denied", failure)
`

const inContainer = `set -eu
# sudo's policy as on a host: node may (here: runs the command as node), nobody else.
printf '#!/bin/sh\\nif [ "$(id -u)" = 1000 ]; then [ "$1" = -n ] && shift; exec "$@"; fi\\necho "sudo: a password is required" >&2; exit 1\\n' > /usr/local/bin/sudo
chmod 755 /usr/local/bin/sudo
mkdir -p /workspace && chown node:node /workspace && cd /workspace
run() { LP_CANARY=lp-canary-law LP_OTHER=lp-other-law EFFECT_CI_ENV=LP_CANARY,LP_OTHER "$@"; }
report() { echo "{\\"cli\\":\\"$1\\",\\"holder\\":\\"$(cat holder | tr '\\n' ' ')\\",\\"sibling\\":\\"$(cat sibling | tr '\\n' ' ')\\",\\"uids\\":\\"$(sort -u uids | tr '\\n' ' ')\\"}"; rm -f holder sibling uids; }
run env -0 | node /law/launcher.mjs node /repo/packages/ci/$LAW/law.ts
report launcher
run setpriv --reuid=node --regid=node --clear-groups node /repo/packages/ci/$LAW/law.ts
report control
run env -0 | node /law/launcher.mjs node /repo/packages/ci/$LAW/sudo.ts
echo "{\\"privileged\\":\\"$(cat privileged)\\",\\"hint\\":$(grep -c 'has no sudo on this host' denied || true)}"
`

test("a step's commands cannot read the CLI's or another step's environment through /proc", { skip: !docker && `needs Docker and ${image}` }, () => {
  const repo = fileURLToPath(new URL("../../..", import.meta.url))
  const lawDirectory = mkdtempSync(join(fileURLToPath(new URL("..", import.meta.url)), ".step-users-law-"))
  try {
    writeFileSync(join(lawDirectory, "law.ts"), law)
    writeFileSync(join(lawDirectory, "launcher.mjs"), stepUsersLauncher)
    writeFileSync(join(lawDirectory, "sudo.ts"), sudoLaw)
    const output = execFileSync("docker", ["run", "--rm", "-v", `${repo}:/repo:ro`, "-v", `${lawDirectory}:/law:ro`,
      "-e", `LAW=${lawDirectory.split("/").at(-1)}`, image, "sh", "-c", inContainer], { encoding: "utf8", timeout: 180_000 })
    const [isolated, control, sudo] = output.trim().split("\n").map(line => JSON.parse(line) as Record<string, string>)
    // The control: without the launcher, the sibling's scan finds LP_CANARY (the CLI's environment).
    assert.notEqual(control!.sibling.trim(), "", "the probe sees a shared-uid CLI's environment")
    // The law: under the launcher, no step reads what it was not handed.
    assert.equal(isolated!.sibling.trim(), "", "the sibling read LP_CANARY from another process")
    assert.equal(isolated!.holder.trim(), "", "the holder read the CLI's LP_OTHER")
    const uids = isolated!.uids.trim().split(" ").map(Number)
    assert.equal(uids.length, 2, "each step its own uid")
    assert.ok(uids.every(uid => uid >= 20000), String(uids))
    // { sudo: true }: the image user's commands, with sudo (outside the isolation, by choice).
    assert.equal(String(sudo!.privileged), "1000", "a { sudo: true } step runs as the image user, whom sudo allows")
    // Without it: sudo fails, and the step's failure says what to do.
    assert.equal(Number(sudo!.hint), 1, "the failure names CI.image and { sudo: true }")
  } finally { rmSync(lawDirectory, { recursive: true, force: true }) }
})
