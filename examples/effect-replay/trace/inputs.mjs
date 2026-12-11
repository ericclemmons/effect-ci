// Runs inside the trace Container, after a job: turns effect-ci-trace's raw record into the
// job's inputs, the way packages/ci/src/trace.ts `tracedInputs` does, plus one correction:
// a read through a node_modules symlink into the workspace (pnpm links workspace packages)
// is a read of that workspace file, not of an installed dependency.
//
//   node inputs.mjs <root> <raw.json> <out.json> <seconds>
import { readFileSync, realpathSync, writeFileSync } from "node:fs"
import { isAbsolute, relative, resolve } from "node:path"

const [root, rawFile, outFile, seconds] = process.argv.slice(2)
const raw = JSON.parse(readFileSync(rawFile, "utf8"))

const inside = (path) => {
  const rel = relative(root, isAbsolute(path) ? resolve(path) : resolve(root, path))
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) return undefined
  const [top, next] = rel.split("/")
  if (top === ".git" || (top === ".effect-ci" && next === "cache")) return undefined
  return rel
}
const installed = (rel) => rel.split("/").includes("node_modules")
const writes = new Set(raw.writes.map(inside).filter((p) => p !== undefined))
const covers = (path) => writes.has(path) || [...writes].some((w) => w.startsWith(`${path}/`))

let viaSymlink = 0, lockfile = false, outside = 0, dependency = 0
const input = (path) => {
  let rel = inside(path)
  if (rel === undefined) { outside++; return undefined }
  if (installed(rel)) {
    // pnpm links workspace packages into node_modules: follow the link.
    let real
    try { real = inside(realpathSync(resolve(root, rel))) } catch { real = undefined }
    if (real !== undefined && !installed(real)) { viaSymlink++; rel = real }
    else { lockfile = true; dependency++; return undefined }
  }
  if (covers(rel)) return undefined
  return rel
}
const files = [...new Set(raw.reads.map(input).filter((p) => p !== undefined))].sort()
const dirs = [...new Set(raw.readDirs.map(input).filter((p) => p !== undefined))].sort()
writeFileSync(outFile, JSON.stringify({
  exitCode: raw.exitCode, incomplete: raw.incomplete, seconds: Number(seconds),
  lockfile, files, dirs,
  counts: { reads: raw.reads.length, readDirs: raw.readDirs.length, writes: raw.writes.length, outsideRoot: outside, installedDependency: dependency, viaSymlink },
}))
console.log(`exit ${raw.exitCode}${raw.incomplete ? ` INCOMPLETE ${raw.incomplete}` : ""}: ${files.length} files, ${dirs.length} dirs (${viaSymlink} via node_modules links, ${dependency} dependency reads)`)
