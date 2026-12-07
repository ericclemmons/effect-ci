import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import pc from "picocolors";
mkdirSync("dist", { recursive: true });
writeFileSync("dist/out.txt", readFileSync("src/message.js", "utf8").toUpperCase());
console.log(pc.green("built dist/out.txt"));
