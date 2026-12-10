#!/usr/bin/env node
// Generates a Turbo monorepo shaped like a real product repo: layers of
// libraries feeding apps. Every task does real work (tsc, vitest, esbuild);
// there are no sleeps or synthetic CPU loops. Deterministic for a given seed.
//
//   node generate.mjs --out app --packages 40 --modules 12 --seed 1
import fs from "node:fs"
import path from "node:path"
import { parseArgs } from "node:util"

const { values } = parseArgs({
  options: {
    out: { type: "string", default: "app" },
    packages: { type: "string", default: "40" },
    modules: { type: "string", default: "12" },
    seed: { type: "string", default: "1" },
  },
})
const out = path.resolve(values.out)
const total = Number(values.packages)
const modules = Number(values.modules)
if (!(total >= 4 && total <= 200 && modules >= 1 && modules <= 200)) throw Error("--packages 4..200, --modules 1..200")

let state = Number(values.seed) >>> 0 || 1
const random = () => ((state = (Math.imul(state, 1664525) + 1013904223) >>> 0) / 2 ** 32)
const pick = (items, count) => {
  const pool = [...items], chosen = []
  while (chosen.length < count && pool.length) chosen.push(pool.splice(Math.floor(random() * pool.length), 1)[0])
  return chosen.sort((a, b) => a.name.localeCompare(b.name))
}

// Layers, bottom to top: foundation → data → domain → feature → apps.
const appCount = Math.max(2, Math.round(total * 0.15))
const libCount = total - appCount
const shares = [0.15, 0.25, 0.3, 0.3]
const layerSizes = shares.map(share => Math.max(1, Math.round(libCount * share)))
layerSizes[3] = Math.max(1, libCount - layerSizes[0] - layerSizes[1] - layerSizes[2])
const layerNames = ["foundation", "data", "domain", "feature"]
const libs = []
layerSizes.forEach((size, layer) => {
  for (let index = 0; index < size; index++) {
    const below = libs.filter(lib => lib.layer < layer)
    const near = below.filter(lib => lib.layer === layer - 1)
    const deps = layer === 0 ? [] : [
      ...pick(near, 1),
      ...pick(below, Math.floor(random() * 3)),
    ].filter((dep, i, all) => all.findIndex(other => other.name === dep.name) === i)
    libs.push({ kind: "lib", layer, name: `${layerNames[layer]}-${index + 1}`, deps })
  }
})
const apps = Array.from({ length: appCount }, (_, index) => ({
  kind: "app", layer: 4, name: `app-${index + 1}`,
  deps: pick(libs.filter(lib => lib.layer >= 2), 3 + Math.floor(random() * 4)),
}))
const packages = [...libs, ...apps]
const scope = name => `@bench/${name}`
const ident = name => name.replace(/-(\w)/g, (_, c) => c.toUpperCase())

// One module: data model, parser, validation, an indexed store and reports,
// plus imports from dependencies so tsc checks across package boundaries.
const moduleSource = (pkg, m) => {
  const id = `${ident(pkg.name)}M${m}`
  const T = id[0].toUpperCase() + id.slice(1)
  const dep = pkg.deps[m % Math.max(1, pkg.deps.length)]
  const depT = dep ? `${ident(dep.name)[0].toUpperCase()}${ident(dep.name).slice(1)}M${1 + (m % modules)}` : undefined
  const imports = dep ? `import { summarize${depT}, type ${depT}Record } from "${scope(dep.name)}"\n` : ""
  const parent = dep ? `\n  readonly parent?: ${depT}Record` : ""
  const parentSummary = dep ? `\n  const upstream = summarize${depT}(records.flatMap(record => record.parent ? [record.parent] : []))` : "\n  const upstream = { count: 0, total: 0 }"
  return `${imports}export type ${T}Status = "draft" | "active" | "suspended" | "archived"

export interface ${T}Record {
  readonly id: string
  readonly name: string
  readonly status: ${T}Status
  readonly amount: number
  readonly tags: ReadonlyArray<string>
  readonly createdAt: number${parent}
}

export type ${T}Event =
  | { readonly kind: "created"; readonly record: ${T}Record }
  | { readonly kind: "renamed"; readonly id: string; readonly name: string }
  | { readonly kind: "adjusted"; readonly id: string; readonly delta: number }
  | { readonly kind: "tagged"; readonly id: string; readonly tag: string }
  | { readonly kind: "transitioned"; readonly id: string; readonly to: ${T}Status }

export type ${T}Result<A> = { readonly ok: true; readonly value: A } | { readonly ok: false; readonly error: string }

const statuses: ReadonlyArray<${T}Status> = ["draft", "active", "suspended", "archived"]
const transitions: Readonly<Record<${T}Status, ReadonlyArray<${T}Status>>> = {
  draft: ["active", "archived"],
  active: ["suspended", "archived"],
  suspended: ["active", "archived"],
  archived: [],
}

export function parse${T}(line: string): ${T}Result<${T}Record> {
  const [id, name, status, amount, tags, createdAt] = line.split(",")
  if (!id || !name) return { ok: false, error: "missing id or name" }
  if (!statuses.includes(status as ${T}Status)) return { ok: false, error: \`unknown status: \${status}\` }
  const value = Number(amount)
  if (!Number.isFinite(value)) return { ok: false, error: \`invalid amount: \${amount}\` }
  return {
    ok: true,
    value: {
      id, name, status: status as ${T}Status, amount: value,
      tags: (tags ?? "").split("|").filter(Boolean),
      createdAt: Number(createdAt ?? 0),
    },
  }
}

export function format${T}(record: ${T}Record): string {
  return [record.id, record.name, record.status, record.amount, record.tags.join("|"), record.createdAt].join(",")
}

export function canTransition${T}(from: ${T}Status, to: ${T}Status): boolean {
  return transitions[from].includes(to)
}

export class ${T}Store {
  readonly #records = new Map<string, ${T}Record>()
  readonly #byTag = new Map<string, Set<string>>()

  apply(event: ${T}Event): ${T}Result<${T}Record> {
    switch (event.kind) {
      case "created": {
        if (this.#records.has(event.record.id)) return { ok: false, error: "duplicate" }
        this.#put(event.record)
        return { ok: true, value: event.record }
      }
      case "renamed": return this.#update(event.id, record => ({ ...record, name: event.name }))
      case "adjusted": return this.#update(event.id, record => ({ ...record, amount: record.amount + event.delta }))
      case "tagged": return this.#update(event.id, record =>
        record.tags.includes(event.tag) ? record : { ...record, tags: [...record.tags, event.tag] })
      case "transitioned": {
        const current = this.#records.get(event.id)
        if (!current) return { ok: false, error: "missing" }
        if (!canTransition${T}(current.status, event.to)) return { ok: false, error: \`\${current.status} -> \${event.to}\` }
        return this.#update(event.id, record => ({ ...record, status: event.to }))
      }
    }
  }

  get(id: string): ${T}Record | undefined {
    return this.#records.get(id)
  }

  withTag(tag: string): ReadonlyArray<${T}Record> {
    return [...(this.#byTag.get(tag) ?? [])].flatMap(id => this.#records.get(id) ?? [])
  }

  all(): ReadonlyArray<${T}Record> {
    return [...this.#records.values()].sort((left, right) => left.createdAt - right.createdAt || left.id.localeCompare(right.id))
  }

  #put(record: ${T}Record): void {
    this.#records.set(record.id, record)
    for (const tag of record.tags) {
      const ids = this.#byTag.get(tag) ?? new Set<string>()
      ids.add(record.id)
      this.#byTag.set(tag, ids)
    }
  }

  #update(id: string, change: (record: ${T}Record) => ${T}Record): ${T}Result<${T}Record> {
    const current = this.#records.get(id)
    if (!current) return { ok: false, error: "missing" }
    const next = change(current)
    this.#put(next)
    return { ok: true, value: next }
  }
}

export interface ${T}Summary {
  readonly count: number
  readonly total: number
  readonly byStatus?: Readonly<Partial<Record<${T}Status, number>>>
  readonly topTags?: ReadonlyArray<readonly [string, number]>
  readonly upstream?: { readonly count: number; readonly total: number }
}

export function summarize${T}(records: ReadonlyArray<${T}Record>): ${T}Summary {
  const byStatus: Partial<Record<${T}Status, number>> = {}
  const tags = new Map<string, number>()
  let total = 0
  for (const record of records) {
    byStatus[record.status] = (byStatus[record.status] ?? 0) + 1
    total += record.amount
    for (const tag of record.tags) tags.set(tag, (tags.get(tag) ?? 0) + 1)
  }${parentSummary}
  const topTags = [...tags].sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0])).slice(0, 5)
  return { count: records.length, total: Math.round(total * 100) / 100, byStatus, topTags, upstream: { count: upstream.count, total: upstream.total } }
}

export function generate${T}(count: number, seed = ${m + 1}): ReadonlyArray<${T}Record> {
  let state = seed
  const next = () => (state = (state * 48271) % 2147483647)
  return Array.from({ length: count }, (_, index) => ({
    id: \`${pkg.name}-${m}-\${index}\`,
    name: \`record \${next() % 1000}\`,
    status: statuses[next() % statuses.length]!,
    amount: (next() % 100000) / 100,
    tags: ["alpha", "beta", "gamma", "delta"].filter(() => next() % 3 === 0),
    createdAt: next() % 1_000_000,
  }))
}
`
}

const testSource = (pkg, m) => {
  const T = (s => s[0].toUpperCase() + s.slice(1))(`${ident(pkg.name)}M${m}`)
  return `import { describe, expect, it } from "vitest"
import { ${T}Store, canTransition${T}, format${T}, generate${T}, parse${T}, summarize${T} } from "../src/m${m}.js"

describe("${T}", () => {
  const records = generate${T}(2000)

  it("round-trips through the line format", () => {
    for (const record of records) {
      const parsed = parse${T}(format${T}(record))
      expect(parsed.ok).toBe(true)
      if (parsed.ok) expect(parsed.value).toEqual(record)
    }
  })

  it("rejects malformed lines", () => {
    expect(parse${T}("")).toEqual({ ok: false, error: "missing id or name" })
    expect(parse${T}("a,b,unknown,1,,0").ok).toBe(false)
    expect(parse${T}("a,b,draft,NaN,,0").ok).toBe(false)
  })

  it("applies events in order", () => {
    const store = new ${T}Store()
    for (const record of records) expect(store.apply({ kind: "created", record }).ok).toBe(true)
    expect(store.apply({ kind: "created", record: records[0]! }).ok).toBe(false)
    for (const record of records.slice(0, 500)) {
      store.apply({ kind: "adjusted", id: record.id, delta: 10 })
      store.apply({ kind: "tagged", id: record.id, tag: "reviewed" })
    }
    expect(store.withTag("reviewed")).toHaveLength(500)
    expect(store.all()).toHaveLength(records.length)
  })

  it("only allows valid transitions", () => {
    expect(canTransition${T}("draft", "active")).toBe(true)
    expect(canTransition${T}("archived", "active")).toBe(false)
    const store = new ${T}Store()
    const record = { ...records[0]!, status: "draft" as const }
    store.apply({ kind: "created", record })
    expect(store.apply({ kind: "transitioned", id: record.id, to: "suspended" }).ok).toBe(false)
    expect(store.apply({ kind: "transitioned", id: record.id, to: "active" }).ok).toBe(true)
  })

  it("summarizes totals and tags", () => {
    const summary = summarize${T}(records)
    expect(summary.count).toBe(records.length)
    expect(Object.values(summary.byStatus ?? {}).reduce((sum, count) => sum + (count ?? 0), 0)).toBe(records.length)
    expect(summary.topTags?.length).toBeLessThanOrEqual(5)
  })
})
`
}

const write = (file, body) => {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, body)
}
const json = value => JSON.stringify(value, null, 2) + "\n"

fs.rmSync(out, { recursive: true, force: true })
write(path.join(out, "package.json"), json({
  name: "turbo-split-bench-app",
  private: true,
  type: "module",
  packageManager: "npm@11.19.0",
  workspaces: ["packages/*"],
  devDependencies: { esbuild: "0.28.1", turbo: "2.11.10", typescript: "7.1.1-rc", vitest: "5.1.2" },
}))
write(path.join(out, ".gitignore"), "node_modules\ndist\n.turbo\n.effect-ci\n")
write(path.join(out, "tsconfig.base.json"), json({
  compilerOptions: {
    target: "es2023", module: "esnext", moduleResolution: "bundler", lib: ["es2023", "dom"],
    strict: true, declaration: true, skipLibCheck: true, isolatedModules: true, types: [],
  },
}))
write(path.join(out, "turbo.json"), json({
  $schema: "https://turborepo.com/schema.json",
  agentGuidance: false,
  tasks: {
    build: { dependsOn: ["^build"], inputs: ["src/**", "tsconfig.json", "$TURBO_ROOT$/tsconfig.base.json"], outputs: ["dist/**"], tags: ["ci"] },
    test: { dependsOn: ["^build"], inputs: ["src/**", "test/**"], outputs: [], tags: ["ci"] },
    typecheck: { dependsOn: ["^build"], inputs: ["src/**", "tsconfig.json", "$TURBO_ROOT$/tsconfig.base.json"], outputs: [], tags: ["ci"] },
  },
}))
write(path.join(out, "bench.json"), json({ packages: total, modules, seed: Number(values.seed), apps: appCount, layers: layerSizes }))

for (const pkg of packages) {
  const dir = path.join(out, "packages", pkg.name)
  const dependencies = Object.fromEntries(pkg.deps.map(dep => [scope(dep.name), "1.0.0"]))
  for (let m = 1; m <= modules; m++) {
    write(path.join(dir, "src", `m${m}.ts`), moduleSource(pkg, m))
    write(path.join(dir, "test", `m${m}.test.ts`), testSource(pkg, m))
  }
  const index = Array.from({ length: modules }, (_, i) => `export * from "./m${i + 1}.js"\n`).join("")
  if (pkg.kind === "lib") {
    write(path.join(dir, "src", "index.ts"), index)
    write(path.join(dir, "tsconfig.json"), json({ extends: "../../tsconfig.base.json", compilerOptions: { rootDir: "src", outDir: "dist" }, include: ["src"] }))
    write(path.join(dir, "package.json"), json({
      name: scope(pkg.name), version: "1.0.0", private: true, type: "module",
      exports: { ".": { types: "./dist/index.d.ts", default: "./dist/index.js" } },
      scripts: { build: "tsc -p tsconfig.json", typecheck: "tsc -p tsconfig.json --noEmit", test: "vitest run --reporter=dot" },
      dependencies,
    }))
  } else {
    const uses = pkg.deps.map(dep => {
      const T = (s => s[0].toUpperCase() + s.slice(1))(`${ident(dep.name)}M1`)
      return { dep, T }
    })
    write(path.join(dir, "src", "main.ts"), [
      index,
      ...uses.map(({ dep, T }) => `import { generate${T}, summarize${T} } from "${scope(dep.name)}"\n`),
      `export const report = {\n`,
      ...uses.map(({ dep, T }) => `  "${dep.name}": summarize${T}(generate${T}(100)),\n`),
      `}\n`,
      `if (typeof document !== "undefined") document.body.textContent = JSON.stringify(report)\n`,
    ].join(""))
    write(path.join(dir, "tsconfig.json"), json({ extends: "../../tsconfig.base.json", compilerOptions: { noEmit: true }, include: ["src"] }))
    write(path.join(dir, "package.json"), json({
      name: scope(pkg.name), version: "1.0.0", private: true, type: "module",
      scripts: {
        build: "esbuild src/main.ts --bundle --minify --format=esm --outfile=dist/app.js",
        typecheck: "tsc -p tsconfig.json",
        test: "vitest run --reporter=dot",
      },
      dependencies,
    }))
  }
}

const edges = packages.reduce((sum, pkg) => sum + pkg.deps.length, 0)
console.log(`Generated ${packages.length} packages (${libs.length} libraries in layers ${layerSizes.join("/")}, ${apps.length} apps), ` +
  `${edges} dependency edges, ${packages.length * modules} modules, ${packages.length * modules} test files → ${path.relative(process.cwd(), out) || "."}`)
