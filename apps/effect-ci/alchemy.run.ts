// The standalone host is deployed entirely through Alchemy.
import { fileURLToPath } from "node:url"
import { hostStack, prepareDeployment } from "./infrastructure.ts"

await prepareDeployment()

export default hostStack({ kind: "source", app: fileURLToPath(new URL(".", import.meta.url)) })
