// Like a cargo build script: make an output folder, clear what an earlier build left in it, then
// write the output. out/logs/ stays empty.
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"

mkdirSync("out/logs", { recursive: true })
for (const name of readdirSync("out/logs")) rmSync(`out/logs/${name}`)
writeFileSync("out/greeting.txt", readFileSync("src/greeting.txt", "utf8").toUpperCase())
console.log("built out/greeting.txt")
