/**
 * What a step's commands get on a host: the image's PATH, one constant list, and what the step declares with `CI.env`.
 * No other variable reaches them, so none can change a result unseen, and none has to be compared.
 * On your own machine a command gets your shell's variables.
 */
import { existsSync } from "node:fs"
import { constantEnvironment } from "./internal.ts"
import { projectNodeHome } from "./project-node.ts"

/** Passed on as this process got them. None can change a result: the image and the host's own command set PATH and HOME, the
 * task cache belongs to this run alone, the certificate is the host's proxy's, and without the tracer's own, reads are missed. */
const passed = ["PATH", "HOME", "VP_REMOTE_CACHE", "VP_REMOTE_CACHE_URL", "NODE_EXTRA_CA_CERTS",
  "FSPY", "FSPY_PAYLOAD", "FSPY_LAUNCH", "LD_PRELOAD", "EFFECT_CI_TRACED"] as const

/** Whether this process runs a host's check, not a run on your own machine. */
export const onHost = (): boolean => process.env.EFFECT_CI_HOST_WORKSPACE === "1"

export const stepEnvironment = (env: NodeJS.ProcessEnv): Record<string, string> => {
  const given = { ...Object.fromEntries(passed.flatMap(name => env[name] === undefined ? [] : [[name, env[name]!]])), ...constantEnvironment }
  // The Node.js the project names is first (its install put it there). The CLI stays on the host's own.
  const node = `${projectNodeHome}/current/bin`
  return existsSync(node) ? { ...given, PATH: `${node}:${env.PATH ?? ""}` } : given
}
