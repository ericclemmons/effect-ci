// The standalone host is deployed entirely through Alchemy.
import { fileURLToPath } from "node:url"
import { hostStack, hostConfigDirectory } from "./infrastructure.ts"

process.env.ALCHEMY_DIR ??= `${hostConfigDirectory()}/alchemy`

export default hostStack({ kind: "source", app: fileURLToPath(new URL(".", import.meta.url)) })
