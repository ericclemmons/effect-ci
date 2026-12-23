// Runs in a project's Container, before any of its code: `image-install-main.js use <checkout> <cache path>...`; and in the
// build of its image, around its install: `image-install-main.js before <checkout>`, `image-install-main.js record <checkout> <command>`.
import { dirname } from "node:path"
import { beforeInstall, recordInstall, useInstall } from "./image-install.ts"

const [task, root, ...rest] = process.argv.slice(2) as [string, string, ...string[]]
if (task === "before") beforeInstall(root, dirname(root))
else console.error(`the image's install: ${task === "record" ? recordInstall(root, dirname(root), rest[0]!) : useInstall(root, dirname(root), rest)}`)
