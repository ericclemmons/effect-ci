// The standalone host is deployed entirely through Alchemy.
import { fileURLToPath } from "node:url"
import { buildSources, hostStack, prepareDeployment } from "./infrastructure.ts"
import { checkPlanner } from "./plan-sdk-source.ts"
import { prepareLogins } from "./sign-in.ts"

const app = fileURLToPath(new URL(".", import.meta.url))
const deploying = ["deploy", "plan"].some(command => process.argv.includes(command))
const { access, unfinished: _u, deployed: _, ...login } = await prepareDeployment({ host: true, source: { kind: "source", app }, takeNothingOver: deploying })
if (deploying) await prepareLogins(login, process.env.EFFECT_CI_WORKER_NAME || "effect-ci", process.env, access)
buildSources(app)
if (deploying) checkPlanner(app)

export default hostStack({ kind: "source", app })
