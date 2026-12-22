// The real CLI in the host's wrapper: a `trace: false` step refuses a commit whose message says WIP. The
// second commit has the first one's files and a WIP message, so nothing but the commit itself tells them apart.
import assert from "node:assert/strict"
import test from "node:test"; import { execFileSync, spawnSync } from "node:child_process"; import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"; import { join } from "node:path"; import { tmpdir } from "node:os"; import { fileURLToPath } from "node:url"
import { checkExit } from "@effect-ci/ci/internal"; import * as Supersede from "@effect-ci/ci/supersede"; import { traceBinary } from "@effect-ci/ci/trace"
import { BranchState, branchSupersede, reusedResult, runSuperseded, untracedCheckMarker } from "./branch-supersede.ts"
const bin = fileURLToPath(new URL("../../cli/src/effect-ci.ts", import.meta.url)), ci = new URL("../../ci/src/index.ts", import.meta.url).href
const storage = () => { const m = new Map<string, any>(); return { get: async (k: any) => structuredClone(m.get(k)), put: async (k: any, v?: any) => { typeof k === "string" ? m.set(k, structuredClone(v)) : Object.entries(k).forEach(([a, b]) => m.set(a, structuredClone(b))) }, delete: async (k: any) => { [k].flat().forEach(x => m.delete(x)) }, list: async ({ prefix = "" }: any = {}) => new Map([...m].filter(([k]) => k.startsWith(prefix))) } as any }
test("an untraced check's pass counts for no other commit, one with the same files either", { skip: !traceBinary() && "no tracer here", timeout: 200_000 }, async t => {
  const temp = () => { const p = realpathSync(mkdtempSync(join(tmpdir(), "r1-1023-"))); t.after(() => rmSync(p, { recursive: true, force: true })); return p }
  const origin = temp(), home = temp(), git = (...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...a], { cwd: origin, encoding: "utf8" }).trim()
  git("init", "-q", "-b", "main"); mkdirSync(join(origin, ".agents")); writeFileSync(join(origin, ".gitignore"), ".effect-ci\n"); writeFileSync(join(origin, "package.json"), '{"type":"module"}')
  writeFileSync(join(origin, ".agents/ci.ts"), `import * as CI from ${JSON.stringify(ci)}
export const message = CI.step("message", function* () { const w = yield* CI.workspace; yield* w.exec("! git log -1 --format=%B | grep -q WIP", { trace: false }) })
export default CI.workflow("w", function* () { yield* message })\n`)
  git("add", "-A"); git("commit", "-qm", "add the feature"); const first = git("rev-parse", "HEAD")
  git("commit", "-q", "--amend", "-m", "WIP"); const amended = git("rev-parse", "HEAD"); git("branch", "keep", first)
  for (const ref of ["feature", "main"]) {
    const objects = new Map<string, any>(), namespace = { getByName: (n: string) => objects.get(n) ?? objects.set(n, Object.assign(new BranchState(storage()), { watch: async () => {}, unwatch: async () => {} })).get(n) } as any
    let n = 0
    const go = async (sha: string) => {
      const plain = { EFFECT_CI_REVISION: sha, EFFECT_CI_EVENT: "push", GITHUB_REF: `refs/heads/${ref}` }
      const options: any = { ...branchSupersede({ namespace, repository: "r", ref: `refs/heads/${ref}`, revision: sha, defaultBranch: "main", environment: "image", tracer: "/usr/local/bin/effect-ci-trace",
        variables: { given: async () => ({}), plain: async () => plain, seal: new BranchState(storage()) }, changes: async (a: string, b: string) => Supersede.commitChanges(origin, a, b) } as any)!, subscribe: async () => async () => {} }
      const root = "/workspace/repository", check: any = { stepId: "message", command: `EFFECT_CI_HOST_WORKSPACE=1 ${untracedCheckMarker} ${process.execPath} the-cli run message --format=text`, cwd: root, root, run: `r${++n}`, commit: sha, interrupt: async () => {} }
      if (await reusedResult(options, check)) return "REUSED"
      await options.coordinator.push(sha)
      const w = temp(), dir = join(w, "repository"); execFileSync("git", ["clone", "-q", origin, dir]); execFileSync("git", ["checkout", "-q", sha], { cwd: dir })
      const { EFFECT_CI_TRACED: _, ...env } = process.env; let ran = false
      const r = await runSuperseded(options, { ...check, readFile: async (p: string) => { const f = join(dir, p); if (!existsSync(f)) return undefined; const text = readFileSync(f, "utf8"); return text.replaceAll(w, "/workspace") },
        // This checkout's own paths last: on a host it is in /workspace too.
        execute: async (c: string) => { ran = true; const r = spawnSync("/bin/sh", ["-c", c.replaceAll("/workspace", w).replaceAll("/usr/local/bin/effect-ci-trace", traceBinary()!).replaceAll("the-cli", bin)], { cwd: dir, encoding: "utf8", env: { ...env, ...plain, HOME: home, AI_AGENT: "" } }); return { exitCode: r.status ?? 1, stdout: r.stdout, stderr: r.stderr } } })
      return ran ? `ran, exit ${r.exitCode}` : "REUSED"
    }
    assert.deepEqual([await go(first), await go(first), await go(amended)], ["ran, exit 0", "REUSED", `ran, exit ${checkExit.own}`], ref)
  }
})
