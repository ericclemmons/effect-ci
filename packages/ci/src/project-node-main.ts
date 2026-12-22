// What the host's install runs, with Node alone: `project-node-main.js <repository> <project folder> <where Node goes>`.
import { installProjectNode, NodeUnavailable } from "./project-node-install.ts"
import { nodeUnavailableExit } from "./project-node.ts"

const [root, folder, home] = process.argv.slice(2) as [string, string, string]
try {
  console.error((await installProjectNode({ root, folder, home })).line)
} catch (error) {
  if (!(error instanceof NodeUnavailable)) throw error
  console.error(`node: ${error.message}`)
  process.exitCode = nodeUnavailableExit
}
