// Runs in a check's Container beside the trace of its CLI: `folder-look-main.js <folder with the two pipes>`.
import { answerLooks } from "./folder-look.ts"

await answerLooks(process.argv[2]!)
