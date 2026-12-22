// Runs in a check's Container, in the check's folder, after it: `check-reads-main.js <trace> <checkout>`.
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import type { RawTrace } from "@effect-ci/ci/trace"
import { checkoutBefore, keptReads, readsFile, summaryText } from "./check-reads.ts"
import { ranTools } from "./ran-tools.ts"

const [trace, root] = process.argv.slice(2) as [string, string]
const read = async (path: string) => existsSync(path) ? readFileSync(path, "utf8") : undefined
const raw = JSON.parse(readFileSync(trace, "utf8")) as RawTrace
const before = raw.incomplete ? undefined : await checkoutBefore(await read(`${trace}.before`), read)
// Whole or not at all.
writeFileSync(`${readsFile(trace)}.part`, summaryText({ ...keptReads(root, process.cwd(), raw, before), tools: ranTools(root) }))
renameSync(`${readsFile(trace)}.part`, readsFile(trace))
