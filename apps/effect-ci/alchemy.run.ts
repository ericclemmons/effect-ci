// The standalone host is deployed entirely through Alchemy.
import { fileURLToPath } from "node:url"
import { buildRepoBrowser, hostStack, prepareDeployment } from "./infrastructure.ts"
import { prepareLogins } from "./sign-in.ts"

const app = fileURLToPath(new URL(".", import.meta.url))
const deploying = ["deploy", "plan"].some(command => process.argv.includes(command))
const { access, deployed: _, ...login } = await prepareDeployment({ host: true, source: { kind: "source", app }, adopt: process.argv.includes("--adopt"),
  takeNothingOver: deploying })
if (deploying) await prepareLogins(login, process.env.EFFECT_CI_WORKER_NAME || "effect-ci", process.env, access)
buildRepoBrowser(app)

export default hostStack({ kind: "source", app })
