/**
 * Agent fan-out reuse benchmark.
 *
 * N agents clone a real monorepo from a real Git remote, commit until their
 * change passes, and land on main (squash, or rebase then fast-forward). CI runs
 * on every agent commit and every main commit. Each strategy decides whether a
 * check can be skipped:
 *
 *   none       every check runs (the usual GitHub setup)
 *   commit     reuse only on the exact same commit (signed Git notes per commit)
 *   inputs     effect-ci input evidence in Git notes: reuse when every file the
 *              check read is unchanged, on any commit (the real read/write/match
 *              code from packages/ci, pushed to the remote, newest 20 per check)
 *   receipts   the same input evidence, held by a host instead of a notes ref
 *              (no push races, no 20-record cap)
 *
 * Checks really run (and really fail on a bad commit). Their cost in minutes is
 * nominal, so results compare strategies rather than measure this laptop.
 *
 *   node examples/fanout-reuse-bench/bench.ts [--agents 10] [--seed 1] [--packages 8] [--json out.json]
 *     [--only none,commit,inputs,receipts] [--combos per-package/squash,whole-repo/queue]
 */
import { execFile, execFileSync } from "node:child_process"
import { generateKeyPairSync, sign, verify, createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { promisify } from "node:util"
import {
  canonical, matchesInputEvidence, readInputEvidenceRecords, writeInputEvidenceRecords,
  type InputEvidence, type PathEvidence, type SignedInputEvidence,
} from "../../packages/ci/src/input-evidence.ts"
import { setVariables } from "../../packages/ci/src/input-evidence-match.ts"

const run = promisify(execFile)
const arg = (name: string, fallback: string) => {
  const i = process.argv.indexOf(`--${name}`)
  return i > 0 ? process.argv[i + 1]! : fallback
}
const AGENTS = Number(arg("agents", "10")), SEED = Number(arg("seed", "1")), PACKAGES = Number(arg("packages", "8"))
const JSON_OUT = arg("json", "")
const ONLY = arg("only", "")

// ---------------------------------------------------------------------------
// Deterministic scenario.

const rng = (seed: number) => () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff }
type Area = { kind: "package"; pkg: number } | { kind: "docs" } | { kind: "shared" }
interface AgentPlan { id: number; area: Area; commits: Array<{ good: boolean }> }
const plan = (agents: number, seed: number): AgentPlan[] => {
  const r = rng(seed)
  return Array.from({ length: agents }, (_, id) => {
    const roll = r()
    const area: Area = roll < 0.7 ? { kind: "package", pkg: Math.floor(r() * PACKAGES) } : roll < 0.9 ? { kind: "docs" } : { kind: "shared" }
    const count = 1 + Math.floor(r() * 5)
    // Agents iterate until it passes: earlier commits are broken 40% of the time; the last is good.
    return { id, area, commits: Array.from({ length: count }, (_, i) => ({ good: i === count - 1 || r() > 0.4 })) }
  })
}

// ---------------------------------------------------------------------------
// The monorepo and its checks.

const SHARED_USERS = Math.ceil(PACKAGES / 2) // packages 0..k-1 import packages/shared
const pkgDir = (p: number) => `packages/p${p}`
const agentFile = (a: AgentPlan) => a.area.kind === "package" ? `${pkgDir(a.area.pkg)}/src/agent-${a.id}.mjs`
  : a.area.kind === "shared" ? `packages/shared/src/agent-${a.id}.mjs` : `docs/agent-${a.id}.md`
const agentContent = (a: AgentPlan, n: number, good: boolean) => a.area.kind === "docs"
  ? `${good ? "# " : ""}Agent ${a.id} notes, revision ${n}\n`
  : `export const ok = ${good}\nexport const revision = ${n}\n`

const TEST = `import { readdirSync } from "node:fs"
const dirs = [new URL("./src/", import.meta.url)]
if (process.argv[2] === "shared") dirs.push(new URL("../shared/src/", import.meta.url))
for (const dir of dirs) for (const name of readdirSync(dir).sort()) {
  const mod = await import(new URL(name, dir))
  if (mod.ok !== true) { console.error(name + " failed"); process.exit(1) }
}
`
const LINT = `import { readdirSync, readFileSync, statSync } from "node:fs"
const walk = d => readdirSync(d).sort().flatMap(n => n === ".git" ? [] : statSync(d + "/" + n).isDirectory() ? walk(d + "/" + n) : [d + "/" + n])
for (const f of walk("packages").filter(f => f.endsWith(".mjs"))) if (!readFileSync(f, "utf8").endsWith("\\n")) process.exit(1)
`
const DOCS = `import { readdirSync, readFileSync } from "node:fs"
for (const n of readdirSync("docs").sort()) if (!readFileSync("docs/" + n, "utf8").startsWith("# ")) { console.error(n); process.exit(1) }
`

interface Check {
  readonly id: string
  readonly minutes: number
  readonly argv: ReadonlyArray<string>
  /** Directories whose listing the check reads, and files it reads, relative to the repo. */
  readonly reads: (cwd: string) => { dirs: string[]; files: string[] }
}
const listing = (cwd: string, dir: string) => readdirSync(join(cwd, dir)).sort()
const filesIn = (cwd: string, dir: string) => listing(cwd, dir).map(n => `${dir}/${n}`)
const walkFiles = (cwd: string, dir: string): string[] => listing(cwd, dir).flatMap(n => {
  try { return walkFiles(cwd, `${dir}/${n}`) } catch { return [`${dir}/${n}`] }
})
const walkDirs = (cwd: string, dir: string): string[] => [dir, ...listing(cwd, dir).flatMap(n => {
  try { readdirSync(join(cwd, dir, n)); return walkDirs(cwd, `${dir}/${n}`) } catch { return [] }
})]

const packageTest = (p: number): Check => {
  const usesShared = p < SHARED_USERS
  return {
    id: `test p${p}`, minutes: 4, argv: [`${pkgDir(p)}/test.mjs`, ...(usesShared ? ["shared"] : [])],
    reads: cwd => ({
      dirs: [`${pkgDir(p)}/src`, ...(usesShared ? ["packages/shared/src"] : [])],
      files: [`${pkgDir(p)}/test.mjs`, ...filesIn(cwd, `${pkgDir(p)}/src`), ...(usesShared ? filesIn(cwd, "packages/shared/src") : [])],
    }),
  }
}
const wholeTest: Check = {
  id: "test", minutes: 4 * PACKAGES, argv: ["test-all.mjs"],
  reads: cwd => ({ dirs: walkDirs(cwd, "packages"), files: ["test-all.mjs", ...walkFiles(cwd, "packages")] }),
}
const lint: Check = {
  id: "lint", minutes: 2, argv: ["lint.mjs"],
  reads: cwd => ({ dirs: walkDirs(cwd, "packages"), files: ["lint.mjs", ...walkFiles(cwd, "packages").filter(f => f.endsWith(".mjs"))] }),
}
const docs: Check = {
  id: "docs", minutes: 1, argv: ["docs.mjs"],
  reads: cwd => ({ dirs: ["docs"], files: ["docs.mjs", ...filesIn(cwd, "docs")] }),
}
type Granularity = "per-package" | "whole-repo"
const checksFor = (g: Granularity): Check[] =>
  g === "per-package" ? [...Array.from({ length: PACKAGES }, (_, p) => packageTest(p)), lint, docs] : [wholeTest, lint, docs]

const seedRepo = (dir: string) => {
  const write = (path: string, text: string) => { mkdirSync(dirname(join(dir, path)), { recursive: true }); writeFileSync(join(dir, path), text) }
  for (let p = 0; p < PACKAGES; p++) {
    write(`${pkgDir(p)}/test.mjs`, TEST)
    for (let f = 0; f < 3; f++) write(`${pkgDir(p)}/src/m${f}.mjs`, `export const ok = true\nexport const name = "p${p}/m${f}"\n`)
  }
  for (let f = 0; f < 3; f++) write(`packages/shared/src/s${f}.mjs`, `export const ok = true\n`)
  write("test-all.mjs", `import { execFileSync } from "node:child_process"\n` +
    Array.from({ length: PACKAGES }, (_, p) => `execFileSync(process.execPath, ["${pkgDir(p)}/test.mjs"${p < SHARED_USERS ? ', "shared"' : ""}], { stdio: "inherit" })`).join("\n") + "\n")
  write("lint.mjs", LINT); write("docs.mjs", DOCS)
  write("README.md", "# Fan-out bench repo\n"); write("docs/intro.md", "# Intro\n")
}

// ---------------------------------------------------------------------------
// Git.

const ENV = { ...process.env, GIT_AUTHOR_NAME: "Agent", GIT_AUTHOR_EMAIL: "agent@example.invalid", GIT_COMMITTER_NAME: "Agent",
  GIT_COMMITTER_EMAIL: "agent@example.invalid", GIT_AUTHOR_DATE: "2026-12-07T00:00:00Z", GIT_COMMITTER_DATE: "2026-12-07T00:00:00Z" }
const git = async (cwd: string, ...args: string[]) => (await run("git", args, { cwd, env: ENV, maxBuffer: 256 << 20 })).stdout.trim()
const tryGit = async (cwd: string, ...args: string[]) => { try { await git(cwd, ...args); return true } catch { return false } }

// ---------------------------------------------------------------------------
// Strategies.

type StrategyName = "none" | "commit" | "inputs" | "receipts"
interface Stats { pushes: number; pushRetries: number; evicted: number }
interface Strategy {
  readonly name: StrategyName
  /** Bring this clone up to date with shared evidence before a CI run. */
  sync(cwd: string): Promise<void>
  lookup(cwd: string, revision: string, check: Check): Promise<boolean>
  record(cwd: string, revision: string, check: Check): Promise<void>
  /** Publish this clone's new evidence. */
  publish(cwd: string): Promise<void>
}

const { privateKey, publicKey } = generateKeyPairSync("ed25519")
const sha256File = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex")
const evidenceOf = (cwd: string, check: Check): InputEvidence => {
  const { dirs, files } = check.reads(cwd), inputs: Record<string, PathEvidence> = {}
  for (const d of dirs) inputs[d] = { type: "dir", entries: listing(cwd, d) }
  for (const f of files) inputs[f] = { type: "file", sha256: sha256File(join(cwd, f)) }
  return { root: ".", inputs, env: {}, set: setVariables(process.env) }
}
const keyOf = (check: Check) => JSON.stringify({ command: `node ${check.argv.join(" ")}`, repository: "bench", scope: "inputs",
  stepId: check.id, task: check.id, workflowId: "ci" })
const signed = (evidence: InputEvidence): SignedInputEvidence =>
  ({ evidence, signature: Buffer.from(sign(null, Buffer.from(canonical(evidence)), privateKey)).toString("base64url") })
const trusted = (cwd: string, record: SignedInputEvidence) =>
  verify(null, Buffer.from(canonical(record.evidence)), publicKey, Buffer.from(record.signature, "base64url")) &&
  matchesInputEvidence(cwd, record.evidence)

/** A notes ref shared through the remote: fetch, read-modify-write, push, retry on a race. */
const notesRef = (ref: string, stats: Stats) => {
  const pending = new Map<string, Array<() => void>>() // per clone: writes to replay after a lost race
  return {
    async sync(cwd: string) { await tryGit(cwd, "fetch", "-q", "origin", `+${ref}:${ref}`) },
    queue(cwd: string, write: () => void) { write(); pending.set(cwd, [...(pending.get(cwd) ?? []), write]) },
    async publish(cwd: string) {
      const writes = pending.get(cwd) ?? []
      if (!writes.length) return
      pending.delete(cwd)
      stats.pushes++
      for (let attempt = 0; ; attempt++) {
        if (await tryGit(cwd, "push", "-q", "origin", `${ref}:${ref}`)) return
        stats.pushRetries++
        if (attempt > 50) throw Error("notes push kept losing races")
        // Lost the race: take the remote's notes and replay this clone's writes on top.
        await tryGit(cwd, "fetch", "-q", "origin", `+${ref}:${ref}`)
        for (const write of writes) write()
      }
    },
  }
}

const strategies = (stats: Stats): Record<StrategyName, () => Strategy> => ({
  none: () => ({ name: "none", sync: async () => {}, lookup: async () => false, record: async () => {}, publish: async () => {} }),
  commit: () => {
    const ref = "refs/notes/bench-commit", notes = notesRef(ref, stats)
    const passed = async (cwd: string, revision: string): Promise<string[]> => {
      try { return JSON.parse(await git(cwd, "notes", `--ref=${ref}`, "show", revision)) } catch { return [] }
    }
    return {
      name: "commit", sync: notes.sync, publish: notes.publish,
      lookup: async (cwd, revision, check) => (await passed(cwd, revision)).includes(check.id),
      record: async (cwd, revision, check) => {
        const write = () => {
          let list: string[] = []
          try { list = JSON.parse(execFileSync("git", ["notes", `--ref=${ref}`, "show", revision], { cwd, env: ENV, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })) } catch {}
          execFileSync("git", ["notes", `--ref=${ref}`, "add", "-f", "-m", JSON.stringify([...new Set([...list, check.id])]), revision], { cwd, env: ENV, stdio: "ignore" })
        }
        notes.queue(cwd, write)
      },
    }
  },
  inputs: () => {
    const ref = "refs/notes/effect-ci-inputs", notes = notesRef(ref, stats), options = (cwd: string) => ({ cwd, ref: "effect-ci-inputs" })
    return {
      name: "inputs", sync: notes.sync, publish: notes.publish,
      lookup: async (cwd, _revision, check) => readInputEvidenceRecords(options(cwd), keyOf(check)).some(r => trusted(cwd, r)),
      record: async (cwd, _revision, check) => {
        const record = signed(evidenceOf(cwd, check))
        // The adapter's own policy: newest first, at most 20 records per check.
        notes.queue(cwd, () => {
          const existing = readInputEvidenceRecords(options(cwd), keyOf(check)).filter(r => canonical(r.evidence) !== canonical(record.evidence))
          if (existing.length >= 20) stats.evicted += existing.length - 19
          writeInputEvidenceRecords(options(cwd), keyOf(check), [record, ...existing].slice(0, 20))
        })
      },
    }
  },
  receipts: () => {
    const store = new Map<string, SignedInputEvidence[]>()
    return {
      name: "receipts", sync: async () => {}, publish: async () => {},
      lookup: async (cwd, _revision, check) => (store.get(keyOf(check)) ?? []).some(r => trusted(cwd, r)),
      record: async (cwd, _revision, check) => {
        const record = signed(evidenceOf(cwd, check)), list = store.get(keyOf(check)) ?? []
        if (!list.some(r => canonical(r.evidence) === canonical(record.evidence))) store.set(keyOf(check), [record, ...list])
      },
    }
  },
})

// ---------------------------------------------------------------------------
// One run.

type Landing = "squash" | "queue"
interface CiResult { total: number; executed: number; minutes: number; wall: number; passed: boolean }
interface RunResult {
  strategy: StrategyName; granularity: Granularity; landing: Landing
  agent: { total: number; executed: number; minutes: number }
  main: { total: number; executed: number; minutes: number }
  queueMinutes: number
  stats: Stats
}

const ci = async (cwd: string, strategy: Strategy, checks: Check[]): Promise<CiResult> => {
  await strategy.sync(cwd)
  const revision = await git(cwd, "rev-parse", "HEAD")
  let executed = 0, minutes = 0, wall = 0, passed = true
  for (const check of checks) {
    if (await strategy.lookup(cwd, revision, check)) continue
    executed++; minutes += check.minutes; wall = Math.max(wall, check.minutes)
    const ok = await run(process.execPath, [...check.argv], { cwd }).then(() => true, () => false)
    if (ok) await strategy.record(cwd, revision, check)
    else passed = false
  }
  await strategy.publish(cwd)
  return { total: checks.length, executed, minutes, wall, passed }
}

const runOnce = async (name: StrategyName, granularity: Granularity, landing: Landing, agents: AgentPlan[]): Promise<RunResult> => {
  const root = mkdtempSync(join(tmpdir(), "fanout-bench-")), origin = join(root, "origin.git"), seed = join(root, "seed")
  const stats: Stats = { pushes: 0, pushRetries: 0, evicted: 0 }
  const strategy = strategies(stats)[name](), checks = checksFor(granularity)
  const result: RunResult = { strategy: name, granularity, landing, agent: { total: 0, executed: 0, minutes: 0 },
    main: { total: 0, executed: 0, minutes: 0 }, queueMinutes: 0, stats }
  const add = (into: { total: number; executed: number; minutes: number }, r: CiResult) => { into.total += r.total; into.executed += r.executed; into.minutes += r.minutes }
  try {
    await git(root, "init", "-q", "--bare", "-b", "main", origin)
    mkdirSync(seed); seedRepo(seed)
    await git(seed, "init", "-q", "-b", "main"); await git(seed, "add", "-A"); await git(seed, "commit", "-q", "-m", "seed")
    await git(seed, "remote", "add", "origin", origin); await git(seed, "push", "-q", "origin", "main")
    // Main CI on the starting commit, so main has a deployed baseline.
    const main = join(root, "main")
    await git(root, "clone", "-q", origin, main)
    add(result.main, await ci(main, strategy, checks))

    // Agents work concurrently, each in its own clone (its own machine), each on its own branch.
    await Promise.all(agents.map(async a => {
      const dir = join(root, `agent-${a.id}`)
      await git(root, "clone", "-q", origin, dir)
      await git(dir, "checkout", "-q", "-b", `agent-${a.id}`)
      for (const [n, commit] of a.commits.entries()) {
        const file = join(dir, agentFile(a))
        mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, agentContent(a, n, commit.good))
        await git(dir, "add", "-A"); await git(dir, "commit", "-q", "-m", `agent ${a.id} commit ${n}`)
        add(result.agent, await ci(dir, strategy, checks))
      }
      await git(dir, "push", "-q", "origin", `agent-${a.id}`)
    }))

    // The merge queue lands agents one at a time; main CI runs on every new main commit.
    for (const a of agents) {
      const dir = join(root, `agent-${a.id}`)
      if (landing === "squash") {
        await git(main, "fetch", "-q", "origin", `agent-${a.id}`)
        await git(main, "merge", "-q", "--squash", "FETCH_HEAD"); await git(main, "commit", "-q", "-m", `Squash agent ${a.id}`)
        await git(main, "push", "-q", "origin", "main")
      } else {
        // Rebase onto the latest main and re-run the agent's CI before fast-forwarding.
        await git(dir, "fetch", "-q", "origin", "main"); await git(dir, "rebase", "-q", "FETCH_HEAD")
        const recheck = await ci(dir, strategy, checks)
        add(result.agent, recheck); result.queueMinutes += recheck.wall
        await git(dir, "push", "-q", "origin", `HEAD:main`)
        await git(main, "pull", "-q", "--ff-only", "origin", "main")
      }
      const r = await ci(main, strategy, checks)
      add(result.main, r); result.queueMinutes += r.wall + 1 // +1 minute: deploy after main CI
      if (!r.passed) throw Error(`main broke after agent ${a.id}`)
    }
    return result
  } finally { rmSync(root, { recursive: true, force: true }) }
}

// ---------------------------------------------------------------------------

const pct = (part: number, whole: number) => whole ? `${Math.round(100 * part / whole)}%` : "-"
const agents = plan(AGENTS, SEED)
const results: RunResult[] = []
const allCombos: Array<[Granularity, Landing]> = [["per-package", "squash"], ["per-package", "queue"], ["whole-repo", "squash"], ["whole-repo", "queue"]]
const COMBOS = arg("combos", "")
const combos = allCombos.filter(([g, l]) => !COMBOS || COMBOS.split(",").includes(`${g}/${l}`))
console.log(`${AGENTS} agents, ${agents.reduce((n, a) => n + a.commits.length, 0)} agent commits, ${PACKAGES} packages, seed ${SEED}\n`)
for (const [granularity, landing] of combos) {
  console.log(`== ${granularity} checks, ${landing} landing`)
  console.log("strategy   main skipped   agent skipped   compute min   queue min   notes pushes/retries")
  for (const name of ["none", "commit", "inputs", "receipts"] as StrategyName[]) {
    if (ONLY && !ONLY.split(",").includes(name)) continue
    const r = await runOnce(name, granularity, landing, agents)
    results.push(r)
    const compute = r.agent.minutes + r.main.minutes
    console.log(`${name.padEnd(10)} ${pct(r.main.total - r.main.executed, r.main.total).padStart(12)}   ${pct(r.agent.total - r.agent.executed, r.agent.total).padStart(13)}   ${String(compute).padStart(11)}   ${String(r.queueMinutes).padStart(9)}   ${r.stats.pushes}/${r.stats.pushRetries}${r.stats.evicted ? ` (evicted ${r.stats.evicted})` : ""}`)
  }
  console.log()
}
if (JSON_OUT) writeFileSync(JSON_OUT, JSON.stringify({ agents: AGENTS, seed: SEED, packages: PACKAGES, results }, null, 2))
for (const r of results) {
  if (!["inputs", "receipts"].includes(r.strategy) || r.agent.executed + r.main.executed < r.agent.total + r.main.total) continue
  console.error(`${r.strategy} reused nothing (${r.granularity}, ${r.landing}): its evidence never matched.`)
  process.exitCode = 1
}
