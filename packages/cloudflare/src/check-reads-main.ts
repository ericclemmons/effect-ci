// Runs in a check's Container, in the check's folder, after it: `check-reads-main.js <trace> <checkout>`, run as followTrace's `next`.
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { buildFile, packBuild, returnedPath } from "@effect-ci/ci/kept-build"
import { rawTrace } from "@effect-ci/ci/trace"
import { checkoutBefore, keptReads, readsFile, summaryText } from "./check-reads.ts"
import { ranTools } from "./ran-tools.ts"

const [trace, root, , commit, , keep] = process.argv.slice(2) as [string, string, string, string, string, string | undefined]
const read = async (path: string) => existsSync(path) ? readFileSync(path, "utf8") : undefined
const raw = rawTrace(readFileSync(trace, "utf8"))
const before = raw.incomplete ? undefined : await checkoutBefore(await read(`${trace}.before`), read)
const kept = keptReads(root, process.cwd(), raw, before)
const files = keep !== "keep" || !kept.reads ? {} : { files: packBuild({ root, commit, trace: raw, returned: await read(`${root}/${returnedPath}`), to: buildFile(trace) }) }
// Whole or not at all.
writeFileSync(`${readsFile(trace)}.part`, summaryText({ ...kept, tools: ranTools(root), ...files }))
renameSync(`${readsFile(trace)}.part`, readsFile(trace))
