import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import * as CIInternal from "@effect-ci/ci/internal"
import * as Supersede from "@effect-ci/ci/supersede"
import { traceBinary } from "@effect-ci/ci/trace"
import { BranchState, branchSupersede, reusedResult, runSuperseded } from "./branch-supersede.ts"

// A check that asks Git for its origin or its branch gets the same answer on every commit, so it doesn't depend
// on the commit; and its commit's name alone is no reason to run again. Anything else it asks does. The checks, their traces and Git are real; the queue is a stand-in.
const storage = () => {
  const map = new Map<string, any>()
  return { get: async (key: string) => structuredClone(map.get(key)),
    put: async (key: any, value?: any) => { typeof key === "string" ? map.set(key, structuredClone(value)) : Object.entries(key).forEach(([name, item]) => map.set(name, structuredClone(item))) },
    delete: async (key: any) => { [key].flat().forEach(name => map.delete(name)) },
    list: async ({ prefix = "" }: any = {}) => new Map([...map].filter(([name]) => name.startsWith(prefix))) } as any
}

type Git = (...args: ReadonlyArray<string>) => string
interface Host {
  /** Makes the second commit, from the first. */
  readonly next?: (git: Git, at: string) => void
  /** The second run's origin. */
  readonly origin?: string
  /** A tracked `.gitconfig`. */
  readonly tracked?: string
  /** The user's own Git settings, there before the check. */
  readonly settings?: (checkout: string) => string
  /** How a run's checkout is fetched: the commit alone, from the first commit, or whole. */
  readonly fetch?: "alone" | "baseline" | "whole"
  /** A commit between the two, which lands too. */
  readonly between?: (git: Git, at: string) => void
  /** The check is given a secret, or is one a person approves or that waits for one. */
  readonly ships?: "secret" | "approval"
}
/** Whether a commit after the one that passed `check` reuses its pass. */
const reuses = async (t: test.TestContext, check: string, host: Host = {}): Promise<boolean> => !!await reuse(t, check, host)
/** Why it does, and from which commit: "first" is the one that ran. */
const reuse = async (t: test.TestContext, check: string, host: Host = {}): Promise<string | undefined> => {
  const temp = () => { const path = realpathSync(mkdtempSync(join(tmpdir(), "effect-ci-answers-"))); t.after(() => rmSync(path, { recursive: true, force: true })); return path }
  const source = temp()
  const git: Git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd: source, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim()
  git("init", "-q", "-b", "main")
  git("config", "uploadpack.allowAnySHA1InWant", "true")
  mkdirSync(join(source, "folder"))
  writeFileSync(join(source, "folder/kept.txt"), "")
  writeFileSync(join(source, "check.sh"), check)
  writeFileSync(join(source, ".gitignore"), ".effect-ci\n")
  if (host.tracked) writeFileSync(join(source, ".gitconfig"), host.tracked)
  // Git takes a commit that starts with a letter for a setting, and fails on any other.
  const letter = () => { for (let n = 0; (host.tracked || host.settings) && !/^[a-f]/.test(git("rev-parse", "HEAD")); n++) git("commit", "-q", "--amend", "--allow-empty", "-m", `try ${n}`) }
  for (const text of ["zero", "one"]) { writeFileSync(join(source, "README.md"), text); git("add", "-A"); git("commit", "-qm", text) }
  letter()
  const first = git("rev-parse", "HEAD")
  const between: Array<string> = []
  if (host.between) { host.between(git, source); between.push(git("rev-parse", "HEAD")) }
  ;(host.next ?? ((git, at) => { writeFileSync(join(at, "README.md"), "two"); git("commit", "-qam", "two") }))(git, source)
  letter()
  const commits = [first, git("rev-parse", "HEAD")]
  assert.notEqual(commits[0], commits[1])
  const landed: Array<string> = [], states = new Map<string, any>()
  const namespace = { getByName: (name: string) => states.get(name) ?? states.set(name, Object.assign(new BranchState(storage()), { watch: async () => {}, unwatch: async () => {} })).get(name) } as any
  // One project: its runs share their records, whatever its origin is called now.
  const project = "https://host.example/project"
  const queue = async (sha: string, origin: string): Promise<string | undefined> => {
    const made = branchSupersede({ namespace, repository: origin, ref: undefined, revision: sha, queue: { base: "main" }, landings: async () => landed,
      defaultBranch: "main", environment: "image", tracer: "the-tracer", changes: async (from, to) => Supersede.commitChanges(source, from, to) })!
    const shared = branchSupersede({ namespace, repository: project, ref: undefined, revision: sha, queue: { base: "main" }, landings: async () => landed,
      defaultBranch: "main", environment: "image", tracer: "the-tracer", changes: made.changes })!
    const options = { ...shared, changes: made.changes, subscribe: async () => async () => {} }
    const root = "/workspace/repository", work = temp(), at = join(work, "repository")
    const asked = { stepId: "check", command: `${host.ships === "approval" ? `${CIInternal.approvalCheckMarker} ` : ""}sh check.sh`, ...(host.ships === "secret" ? { variables: { TOKEN: { secret: true, seen: "sealed" } } } : {}), cwd: root, root, run: sha, commit: sha, interrupt: async () => {} }
    const pass = await reusedResult(options, asked)
    if (pass) return `${pass.reused.commit === commits[0] ? "first" : "another"}: ${pass.reused.why}`
    // As WorkspaceContainer.checkout does.
    const here = (...args: ReadonlyArray<string>) => execFileSync("git", args, { cwd: at, stdio: "ignore" })
    mkdirSync(at)
    here("init", "-q")
    here("remote", "add", "origin", origin)
    if (host.fetch === "baseline") here("fetch", "--no-tags", "--depth=1", `file://${source}`, `${commits[0]}:refs/effect-ci/baseline`)
    here("fetch", "--no-tags", ...(host.fetch ?? "alone") === "alone" ? ["--depth=1"] : [], `file://${source}`, sha)
    here("checkout", "--force", "FETCH_HEAD")
    // A user of its own: a check may change its settings.
    const HOME = temp()
    writeFileSync(join(HOME, ".gitconfig"), host.settings?.(at) ?? "")
    const { EFFECT_CI_TRACED: _, ...rest } = process.env, env = { ...rest, HOME }
    const { exitCode } = await runSuperseded(options, { ...asked,
      readFile: async path => existsSync(join(at, path)) ? readFileSync(join(at, path), "utf8").replaceAll(work, "/workspace") : undefined,
      execute: async command => {
        // The tracer last: on a host this checkout is in /workspace itself.
        const done = spawnSync("/bin/sh", ["-c", command.replaceAll("/workspace", work).replaceAll("the-tracer", traceBinary()!)], { cwd: at, encoding: "utf8", env })
        return { exitCode: done.status ?? 1, stdout: done.stdout, stderr: done.stderr }
      } })
    assert.equal(exitCode, 0, "the check passes")
    return undefined
  }
  assert.equal(await queue(commits[0]!, project), undefined)
  landed.unshift(commits[0]!)
  for (const commit of between) { await queue(commit, project); landed.unshift(commit) }
  return queue(commits[1]!, host.origin ?? project)
}

const origin = "git config --get remote.origin.url", branch = "git rev-parse --abbrev-ref HEAD"
// As `turbo run --summarize` asks: the commit and branch, then what is changed.
const summary = "GIT_OPTIONAL_LOCKS=0 git rev-parse HEAD --symbolic-full-name HEAD; GIT_OPTIONAL_LOCKS=0 git -c diff.autoRefreshIndex=false diff HEAD --no-ext-diff --no-color"
// As `docker build` asks (buildx, build/git.go) to note the commit with the image: "older", then with what newer ones add.
const image = (settings: string) => ["rev-parse --is-inside-work-tree", "rev-parse --show-toplevel", "show --format=%H HEAD --quiet --", "symbolic-ref -q HEAD || :", "remote get-url origin"]
  .map(asks => `LC_ALL=C git ${settings} ${asks}`).join("; ")
const older = image("-c log.showSignature=false"), newer = `export GIT_TERMINAL_PROMPT=0 GIT_SSH_COMMAND=ssh; ${image("-c protocol.file.allow=user -c log.showSignature=false")}`
const empty = (git: Git) => { git("commit", "-q", "--allow-empty", "-m", "empty") }
const changedReadme = (git: Git, at: string) => { writeFileSync(join(at, "README.md"), "between"); git("commit", "-qam", "between") }
const revert = (git: Git) => { git("revert", "--no-edit", "HEAD") }
const rebased = (git: Git, at: string) => { git("checkout", "-q", "--detach", "HEAD~1"); writeFileSync(join(at, "README.md"), "rebased"); git("commit", "-qam", "rebased") }
const newRoot = (git: Git) => { git("checkout", "-q", "--orphan", "fresh"); git("commit", "-qm", "a new first commit") }

// Where a host's checks run. On a Mac nothing sees what the system's Git reads.
const linux = process.platform !== "linux" && "a host's checks run on Linux"
const same: Record<string, readonly [string, Host?]> = {
  "its origin": [origin],
  "its branch": [branch],
  "both, twice, from a folder, and by Git's own path": [`${origin}; ${branch}; cd folder; ${branch}; /usr/bin/${origin}`],
  "both, on an empty commit": [`${origin}; ${branch}`, { next: empty }],
  "both, on a rebased commit": [`${origin}; ${branch}`, { next: rebased }],
  "both, on a new first commit": [`${origin}; ${branch}`, { next: newRoot }],
  "both, in a checkout from a baseline": [`${origin}; ${branch}`, { fetch: "baseline" }],
  "its branch, without optional locks": [`GIT_OPTIONAL_LOCKS=0 ${branch}`, { next: empty }],
  "its top folder": ["cd folder; git rev-parse --show-cdup"],
  "its files, on an empty commit": ["git rev-parse HEAD^{tree}", { next: empty }],
  "its commit, on an empty commit": ["git rev-parse HEAD", { next: empty }],
  "its commit, on one with another file it never read": ["git rev-parse HEAD"],
  "its commit, two empty commits later": ["git rev-parse HEAD", { between: empty, next: empty }],
  "its commit, on an empty commit in a whole checkout": ["git rev-parse HEAD", { next: empty, fetch: "whole" }],
  "all that Turborepo asks, which reads the index": ["cd folder; git rev-parse --show-cdup; GIT_OPTIONAL_LOCKS=0 git rev-parse HEAD; GIT_OPTIONAL_LOCKS=0 git rev-parse HEAD^{tree}; cat ../.git/index >/dev/null", { next: empty }],
  "what Turborepo's run summary shows": [`${summary}; cat .git/index >/dev/null`, { next: empty }],
  "what docker build notes": [`cd folder; ${older}`],
  "what docker build notes, on an empty commit": [older, { next: empty }],
  "what a newer docker build notes": [`cd folder; ${newer}`],
  "what docker build notes, with a HOME of its own": [`export HOME=$(mktemp -d); ${older}`],
  "both, in a whole checkout": [`${origin}; ${branch}`, { fetch: "whole" }],
}
for (const [name, [check, host]] of Object.entries(same))
  test(`a check that asks Git for ${name} doesn't depend on the commit`, { skip: linux }, async t => assert.equal(await reuses(t, check, host), true))

test("a reused check says why, and which commit's run it is, however many reused it since", { skip: linux }, async t => {
  assert.equal(await reuse(t, "git rev-parse HEAD", { next: empty }), "first: only the commit id changed")
  assert.equal(await reuse(t, "git rev-parse HEAD", { between: empty, next: empty }), "first: only the commit id changed")
  assert.equal(await reuse(t, "cat check.sh"), "first: inputs unchanged")
})

const own = `${origin} >/dev/null; ${branch} >/dev/null; `
const changed: Record<string, readonly [string, Host?]> = {
  "for its origin, which changed": [origin, { origin: "https://host.example/moved" }],
  "for its origin, which changed, on an empty commit": [origin, { origin: "https://host.example/moved", next: empty }],
  "for its commit, on one with another file it read": ["git rev-parse HEAD; cat README.md"],
  "for its commit, after a change to a file it read and its revert": ["git rev-parse HEAD; cat README.md", { between: changedReadme, next: revert }],
  "what Turborepo's run summary shows, when a file changed": [summary],
  "what Turborepo's run summary shows, with a secret": [summary, { next: empty, ships: "secret" }],
  "what is changed, when a tracked file was": [`echo x >> README.md; ${summary}`, { next: empty }],
  "what is changed, when a tracked file was, and was put back": [`cp README.md .effect-ci/kept; echo x >> README.md; ${summary}; cp .effect-ci/kept README.md`, { next: empty }],
  "what is changed, in another way": ["git diff HEAD~0 --no-ext-diff --no-color", { next: empty }],
  "what docker build notes, and reads a file that changed": [`${older}; cat README.md`],
  "what docker build notes, with a secret": [older, { next: empty, ships: "secret" }],
  "what docker build notes, and the commit's message": [`${older}; git log -1 --format=%B`, { next: empty }],
  "for its commit's message, as docker build asks for its name": ["git -c log.showSignature=false show --format=%B HEAD --quiet --", { next: empty }],
  "for its commit, with a secret": ["git rev-parse HEAD", { next: empty, ships: "secret" }],
  "for its commit, with an approval": ["git rev-parse HEAD", { next: empty, ships: "approval" }],
  "for its commit, and its message": ["id=$(git rev-parse HEAD); git log -1 --format=%B $id", { next: empty }],
  "for its commit, and what it is": ["id=$(git rev-parse HEAD); git cat-file -p $id", { next: empty }],
  "for its commit, and reads Git's objects itself": ["git rev-parse HEAD; find .git/objects -type f -exec cat {} + >/dev/null", { next: empty }],
  "for its commit, and reads HEAD itself": ["git rev-parse HEAD; cat .git/HEAD", { next: empty }],
  "for its commit, and reads where the history was cut": ["git rev-parse HEAD; cat .git/shallow", { next: empty }],
  "for the commit before": ["git rev-parse HEAD~1", { next: empty, fetch: "whole" }],
  "for its first commit": ["git rev-list --max-parents=0 HEAD", { next: empty }],
  "for its first commit, on a rebased one": ["git rev-list --max-parents=0 HEAD", { next: rebased }],
  "for its first commit, on a new one": ["git rev-list --max-parents=0 HEAD", { next: newRoot, fetch: "whole" }],
  "for its first commit, from a baseline": ["git rev-list --max-parents=0 HEAD", { next: empty, fetch: "baseline" }],
  "for an object by its hash": ["git cat-file -p $(git rev-list --max-parents=0 HEAD)", { next: empty }],
  "whether it is shallow": ["git rev-parse --is-shallow-repository", { next: empty }],
  "how many commits there are": ["git rev-list --count HEAD", { next: empty, fetch: "whole" }],
  "for its status, with nothing changed": [`${own} git status --porcelain`, { next: empty }],
  "for its status, with a change": [`${own} echo x >> README.md; git status --porcelain`],
  "with one argument more": [`${branch} HEAD`, { next: empty }],
  "with an option before": ["git --no-pager rev-parse --abbrev-ref HEAD", { next: empty }],
  "with a setting": ["git -c core.abbrev=40 rev-parse --abbrev-ref HEAD", { next: empty }],
  "with a variable that steers Git": [`GIT_DIR=.git ${branch}`, { next: empty }],
  "with one, and one that doesn't": [`GIT_OPTIONAL_LOCKS=0 GIT_WORK_TREE=. git rev-parse HEAD^{tree}`, { next: empty }],
  "for its files, which changed": ["git rev-parse HEAD^{tree}"],
  "for a folder's files": ["git rev-parse HEAD:folder", { next: empty }],
  "with a library in Git": [`LD_PRELOAD= ${branch}`, { next: empty }],
  "with Git's settings in variables": [`GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=a.b GIT_CONFIG_VALUE_0=c ${origin}`, { next: empty }],
  "for its short commit": ["git rev-parse --short HEAD", { next: empty }],
  "through another Git": [`mkdir -p .effect-ci/bin; cp /usr/bin/git .effect-ci/bin/git; .effect-ci/bin/${branch}`, { next: empty }],
  "through a program named git": [`mkdir -p .effect-ci/bin; printf '#!/bin/sh\\ncat .git/HEAD\\n' > .effect-ci/bin/git; chmod +x .effect-ci/bin/git; PATH="$PWD/.effect-ci/bin:$PATH" ${branch}`, { next: empty }],
  "under another name": [`mkdir -p .effect-ci/bin; ln -s /usr/bin/git .effect-ci/bin/git-rev-parse; .effect-ci/bin/git-rev-parse --abbrev-ref HEAD || true`, { next: empty }],
  "and reads HEAD itself": [`${own} cat .git/HEAD`, { next: empty }],
  "and reads HEAD by another path": [`${own} cat folder/../.git/HEAD`, { next: empty }],
  "and reads HEAD through a link": [`${own} ln -s "$PWD/.git" .effect-ci/data; cat .effect-ci/data/HEAD`, { next: empty }],
  "and copies Git's data": [`${own} cp -R .git .effect-ci/copy`, { next: empty }],
  "after it made a branch named as its commit": [`git checkout -q -b "b$(git rev-parse HEAD)"; ${branch}`, { next: empty }],
  "after it wrote Git's settings": [`git config a.b c; ${origin}`, { next: empty }],
  "after it wrote Git's settings by hand, and put them back": [`mkdir -p .effect-ci; cp .git/config .effect-ci/config; printf '[remote "origin"]\\n\\turl = mine\\n' >> .git/config; ${origin}; cat .effect-ci/config > .git/config`, { next: empty }],
  "after it moved Git's data, read the commit there and moved it back": [`${own} mv .git .effect-ci/data; cat .effect-ci/data/HEAD; mv .effect-ci/data .git`, { next: empty }],
  "that it moved out of the checkout and back": ["out=$(mktemp -d); mv .git $out/data; git --git-dir=$out/data rev-parse HEAD; mv $out/data .git", { next: empty }],
  "after it moved a part of Git's data and back": [`mkdir -p .effect-ci; mv .git/logs .effect-ci/logs; cat .effect-ci/logs/HEAD; mv .effect-ci/logs .git/logs`, { next: empty }],
  "with settings of the user's that include HEAD": [origin, { next: empty, settings: at => `[include]\n path = ${at}/.git/HEAD\n` }],
  "with tracked settings that include HEAD": [`HOME=$PWD ${origin}`, { next: empty, tracked: "[include]\n path = .git/HEAD\n" }],
  "with its own settings, which include HEAD": [`export HOME=$(mktemp -d); printf "[include]\\n path = $PWD/.git/HEAD\\n" > $HOME/.gitconfig; ${origin} || true`, { next: empty }],
  "with the user's settings, which include HEAD for a while": [`settings=$HOME/.gitconfig; cp $settings $settings.kept; printf "[include]\\n path = $PWD/.git/HEAD\\n" >> $settings; ${origin} || true; mv $settings.kept $settings`, { next: empty }],
  "in a worktree it added": [`git worktree add -q --detach .effect-ci/tree; cd .effect-ci/tree; ${branch}`, { next: empty }],
  "in a worktree it added on a branch": [`git worktree add -q .effect-ci/named; cd .effect-ci/named; ${branch}`, { next: empty }],
  "in a clone it made": [`git clone -q . .effect-ci/clone; cd .effect-ci/clone; ${origin}; ${branch}`, { next: empty }],
}
for (const [name, [check, host]] of Object.entries(changed))
  test(`a check that asks Git ${name} runs again`, { skip: linux }, async t => assert.equal(await reuses(t, `set -e\n${check}`, host), false))

test("a check that asks Git runs again when a file it read changed", { skip: linux }, async t =>
  assert.equal(await reuses(t, `${origin}; ${branch}; cat README.md`), false))

// Real Docker, as GitHub's machines have it: its daemon was there before the check, so nothing traces it or its containers.
// Only where nothing else is checked meanwhile (tracer.yml).
const docker = linux || !process.env.EFFECT_CI_REAL_DOCKER && "needs Docker for itself"
const mounted = 'docker run --rm -v "$PWD":/app busybox cat /app/README.md'
const built = 'mkdir -p .effect-ci/app; printf "FROM scratch\\nCOPY Dockerfile /\\n" > .effect-ci/app/Dockerfile; docker build --tag effect-ci-answers .effect-ci/app'
const withDocker: Record<string, readonly [string, Host, string | undefined]> = {
  "runs a container on the checkout runs again when a file changed": [mounted, {}, undefined],
  "builds an image and runs a container on the checkout runs again when a file changed": [`${built}; ${mounted}`, {}, undefined],
  "runs a container on the checkout is reused on an empty commit": [mounted, { next: empty }, "first: only the commit id changed"],
  "runs a container on the checkout is reused on another commit of the same files": [mounted, { next: newRoot }, "first: only the commit id changed"],
  "runs a container on the checkout, with a secret, runs again on an empty commit": [mounted, { next: empty, ships: "secret" }, undefined],
  "only builds an image is reused when a file it didn't read changed": [built, {}, "first: inputs unchanged"],
}
for (const [name, [check, host, why]] of Object.entries(withDocker))
  test(`a check that ${name}`, { skip: docker }, async t => {
    t.after(() => { spawnSync("docker", ["image", "rm", "effect-ci-answers"]) })
    assert.equal(await reuse(t, `set -e\n${check}`, host), why)
  })
