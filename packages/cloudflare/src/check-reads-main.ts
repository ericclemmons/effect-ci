// Runs in a check's Container, in the check's folder, after it: `check-reads-main.js <trace> <checkout>`, run as followTrace's `next`.
import { existsSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs"
import { buildFile, packBuild, returnedPath } from "@effect-ci/ci/kept-build"
import { rawTrace } from "@effect-ci/ci/trace"
import { checkoutBefore, keptReads, readsFile, summaryText } from "./check-reads.ts"
import { ranTools } from "./ran-tools.ts"
import { sharedTasksOf } from "./shared-tasks.ts"

const [trace, root, , commit, , keep] = process.argv.slice(2) as [string, string, string, string, string, string | undefined]
const read = async (path: string) => existsSync(path) ? readFileSync(path, "utf8") : undefined
const raw = rawTrace(readFileSync(trace, "utf8"))
const before = raw.incomplete ? undefined : await checkoutBefore(await read(`${trace}.before`), read)
const kept = keptReads(root, process.cwd(), raw, before)
const files = keep !== "keep" || !kept.reads || !before ? {} : { files: before.earlier ? { no: "another check ran in its Container before it" } : packBuild({ root, commit, trace: raw,
  before: { paths: before.untracked, at: statSync(`${trace}.before`).mtimeMs }, returned: await read(`${root}/${returnedPath}`), to: buildFile(trace) }) }
// Whole or not at all.
const tasks = raw.incomplete ? undefined : sharedTasksOf(root, raw)
writeFileSync(`${readsFile(trace)}.part`, summaryText({ ...kept, ...(tasks ? { tasks } : {}), tools: ranTools(root), ...files }))
renameSync(`${readsFile(trace)}.part`, readsFile(trace))
