// The plan sandbox's SDK is a generated file (scripts/plan-sdk.mjs), and a Worker bundles the copy on disk. One built
// from other source plans what this host doesn't read: a whole workflow then runs in one Container, with every
// secret its steps declare. So the file names its inputs and their hash, and a deploy compares them with the checkout.
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { join } from "node:path"

/** One hash of `inputs` (paths from `app`) as they are on disk. */
export const sourceHash = (app: string, inputs: ReadonlyArray<string>): string => {
  const hash = createHash("sha256")
  for (const input of inputs) hash.update(`${input}\0${createHash("sha256").update(readFileSync(join(app, input))).digest("hex")}\n`)
  return hash.digest("hex")
}

/** Stops a deploy whose planner wasn't built from the source beside it. */
export const checkPlanner = (app: string, file = join(app, "src/plan-sdk.generated.ts")): void => {
  const refuse = (why: string) => { throw Error(`The host's planner ${why}. Build it from this checkout, then deploy again: node scripts/plan-sdk.mjs (in ${app})`) }
  let text = ""
  try { text = readFileSync(file, "utf8") } catch { refuse("isn't built") }
  const built = /^\/\/ Built from (\{.*\})$/m.exec(text)?.[1]
  if (!built) return refuse("doesn't say what it was built from")
  const { hash, inputs } = JSON.parse(built) as { hash: string; inputs: ReadonlyArray<string> }
  let now: string | undefined
  // An input that is gone is other source too.
  try { now = sourceHash(app, inputs) } catch {}
  if (now !== hash) refuse("was built from other source than this host")
}
