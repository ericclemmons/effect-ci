// The standalone host is deployed entirely through Alchemy.
import { fileURLToPath } from "node:url"
import { buildRepoBrowser, hostStack, prepareDeployment } from "./infrastructure.ts"

const app = fileURLToPath(new URL(".", import.meta.url))
await prepareDeployment({ host: true })
buildRepoBrowser(app)

export default hostStack({ kind: "source", app })
