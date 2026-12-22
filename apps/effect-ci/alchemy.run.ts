// The standalone host is deployed entirely through Alchemy.
import { fileURLToPath } from "node:url"
import { buildRepoBrowser, hostStack, prepareDeployment } from "./infrastructure.ts"

const app = fileURLToPath(new URL(".", import.meta.url))
await prepareDeployment({ host: true, source: { kind: "source", app }, adopt: process.argv.includes("--adopt"),
  takeNothingOver: ["deploy", "plan"].some(command => process.argv.includes(command)) })
buildRepoBrowser(app)

export default hostStack({ kind: "source", app })
