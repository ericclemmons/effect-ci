// A check that reads one folder. CHECK_SECONDS keeps it running long enough to push a new commit.
import { readdirSync, readFileSync } from "node:fs"

const folder = process.argv[2]
console.log(`checking ${folder}/`)
const files = readdirSync(folder).map(name => `${folder}/${name}: ${readFileSync(`${folder}/${name}`, "utf8").trim()}`)
await new Promise(resolve => setTimeout(resolve, Number(process.env.CHECK_SECONDS ?? 0) * 1000))
console.log(`checked ${files.join(", ")}`)
