// Runs in a project's Container, before any of its code: `image-install-main.js use <checkout> <cache path>...`; and in the
// build of its image, after its install: `image-install-main.js record <checkout> <command> <.git before it>`.
import { dirname } from "node:path"
import { recordInstall, useInstall } from "./image-install.ts"

const [task, root, ...rest] = process.argv.slice(2) as [string, string, ...string[]]
console.error(`the image's install: ${task === "record" ? recordInstall(root, dirname(root), rest[0]!, rest[1]!) : useInstall(root, dirname(root), rest)}`)
