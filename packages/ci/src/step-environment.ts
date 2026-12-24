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
export const passed = ["PATH", "HOME", "VP_REMOTE_CACHE", "VP_REMOTE_CACHE_URL", "NODE_EXTRA_CA_CERTS",
  "FSPY", "FSPY_PAYLOAD", "FSPY_LAUNCH", "LD_PRELOAD", "EFFECT_CI_TRACED"] as const

/** What this process was given and hides from ci.ts (event-inputs.ts). Shared by every loaded copy of the SDK. */
export const hiddenVariables: Map<string, string> = ((globalThis as { [key: symbol]: unknown })[Symbol.for("effect-ci/hiddenVariables")] ??= new Map()) as Map<string, string>

/** What a `CI.always` step returned, where another run of a check may compare it: a plain value of a step that ran no
 * command and used no other step. Else why not, for people. */
export type Answer = { readonly value: unknown } | { readonly no: string }
/** What a command read from outside isn't known, so nothing says that its step's answer stands for it. */
export const askedByCommand = "runs a command, so its answer isn't compared"
const answers = ((globalThis as { [key: symbol]: unknown })[Symbol.for("effect-ci/answers")] ??= { given: new Map(), found: new Map() }) as { readonly given: Map<string, unknown>; readonly found: Map<string, Answer> }
/** What this run's host was answered already, by step, and what the steps answered here. Shared by every loaded copy of the SDK. */
export const givenAnswer = answers.given, foundAnswers = answers.found

/** A variable this process was given, hidden or not: how Effect CI reads its own. */
export const givenVariable = (name: string): string | undefined => hiddenVariables.get(name) ?? process.env[name]

/** Whether this process runs a host's check, not a run on your own machine. */
export const onHost = (): boolean => givenVariable("EFFECT_CI_HOST_WORKSPACE") === "1"

export const stepEnvironment = (env: NodeJS.ProcessEnv): Record<string, string> => {
  const given = { ...Object.fromEntries(passed.flatMap(name => env[name] === undefined ? [] : [[name, env[name]!]])), ...constantEnvironment }
  // The Node.js the project names is first (its install put it there). The CLI stays on the host's own.
  const node = `${projectNodeHome}/current/bin`
  return existsSync(node) ? { ...given, PATH: `${node}:${env.PATH ?? ""}` } : given
}
