// print why signed input evidence does not match a checkout: node why.mjs <repo> [noteObject]
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { resolve } from "node:path"
const [cwd, obj] = process.argv.slice(2)
const ref = "effect-ci-inputs"
const objs = obj ? [obj] : execFileSync("git", ["notes", `--ref=${ref}`, "list"], { cwd, encoding: "utf8", maxBuffer: 1 << 28 }).trim().split("\n").map(l => l.split(" ")[1])
for (const o of objs) {
  const recs = JSON.parse(execFileSync("git", ["notes", `--ref=${ref}`, "show", o], { cwd, encoding: "utf8", maxBuffer: 1 << 28 }))
  recs.forEach(({ evidence }, i) => {
    const bad = []
    for (const [p, inp] of Object.entries(evidence.inputs)) {
      const a = resolve(cwd, evidence.root, p), ex = existsSync(a)
      if (inp.type === "missing") { if (ex) bad.push(`now exists: ${p}`) }
      else if (inp.type === "file") { if (!ex) { if (!inp.mayBeMissing) bad.push(`missing: ${p}`) } else if (createHash("sha256").update(readFileSync(a)).digest("hex") !== inp.sha256) bad.push(`changed: ${p}`) }
      else if (inp.type === "dir" && ex && inp.entries) { const e = readdirSync(a).filter(x => x !== ".git").sort().join(","); if (e !== [...inp.entries].sort().join(",")) { const was = new Set(inp.entries), now = e.split(","); bad.push(`dir ${p}: +${now.filter(x => !was.has(x)).length} -${[...was].filter(x => !now.includes(x)).length} entries`) } }
    }
    for (const [n, d] of Object.entries(evidence.env)) { const v = process.env[n]; if ((v === undefined ? null : createHash("sha256").update(v).digest("hex")) !== d) bad.push(`env: ${n}`) }
    console.log(`note ${o.slice(0, 8)} record ${i}: ${Object.keys(evidence.inputs).length} inputs, ${bad.length ? "MISMATCH " + bad.slice(0, 5).join("; ") : "MATCH"}`)
  })
}
