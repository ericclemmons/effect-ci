/**
 * What started a run (its event, branch and commit) as an input of the steps that use it. A pass on
 * main must not stand for a branch on which the step would do more.
 *
 * The variables that say it are taken out of the environment, so no command, library or line of ci.ts
 * can use one unseen. A step gets them through `CI.WorkflowEvent`, whose reads are noted here field by
 * field, or `CI.env("GITHUB_REF")`. What it used is kept with its record and told to the host.
 */
import { createHash } from "node:crypto"
import { pathToFileURL } from "node:url"
import type { Condition } from "./index.ts"
import type { Event } from "./event.ts"
import { constantEnvironment, readVariables } from "./internal.ts"
import { givenVariable, hiddenVariables as hidden, onHost, stepEnvironment } from "./step-environment.ts"
import * as Trace from "./trace.ts"

/** The variables that say what started a run: what a host sets, and what GitHub Actions does. */
export const eventVariables: ReadonlySet<string> = new Set([
  "EFFECT_CI_EVENT", "EFFECT_CI_EVENT_PAYLOAD", "EFFECT_CI_REVISION", "EFFECT_CI_BASE_REVISION",
  "GITHUB_REF", "GITHUB_REF_NAME", "GITHUB_REF_TYPE", "GITHUB_REF_PROTECTED", "GITHUB_HEAD_REF", "GITHUB_BASE_REF",
  "GITHUB_SHA", "GITHUB_EVENT_NAME", "GITHUB_EVENT_PATH",
])

/** What a host says about itself, no secret: a step that names one is compared by it, like by the event's. */
export const hostNames: ReadonlySet<string> = new Set(["EFFECT_CI_HOST_NAME", "EFFECT_CI_HOST_REPOSITORY", "EFFECT_CI_DEPLOY_ACCOUNT_ID"])

/** For a step the workflow asks for once a check failed, as JSON: `{ run, checks: [{ check, error, lines }] }`. */
export const failureVariable = "EFFECT_CI_FAILURE"

/** Whether `CI.env(name)` is a value the host compares, and no secret. */
export const isInput = (name: string): boolean => eventVariables.has(name) || hostNames.has(name) || name === failureVariable

/** The deploy token's account is compared too. `CI.env` doesn't take it for the host's: somebody may have stored it as a secret. */
const isCompared = (name: string): boolean => isInput(name) || name === "CLOUDFLARE_ACCOUNT_ID"

/** Before a name in a step's record: whether it was set, never its value. */
export const whetherSet = "set:"

/** The environment the CLI was started with. */
export const startedWith = (): NodeJS.ProcessEnv => ({ ...process.env, ...Object.fromEntries(hidden) })

export const hiddenNote = (name: string) => `${name} is hidden from this step. Add yield* CI.env("${name}") if it needs it.`

/** The hidden variables `text` names. */
export const hiddenNamed = (text: string): ReadonlyArray<string> =>
  [...hidden.keys()].filter(name => new RegExp(`(?<![A-Za-z0-9_])${name}(?![A-Za-z0-9_])`).test(text))

/**
 * Hides the event variables from everything that loads after it, until the returned function is called. On a host, ci.ts
 * sees what its commands get, and everything else is hidden too: a value it read would change a result unseen.
 * A file of the project at `root` that reads one from `process.env` gets nothing, and `warn` says so once.
 */
export const hideVariables = (root: string, warn: (line: string) => void): (() => void) => {
  const env = process.env, before = { ...env }
  hidden.clear()
  const given = onHost() ? stepEnvironment(env) : undefined
  for (const name of given ? Object.keys(env).filter(name => !Object.hasOwn(given, name)) : eventVariables) if (env[name] !== undefined) { hidden.set(name, env[name]!); delete env[name] }
  if (given) Object.assign(env, constantEnvironment)
  if (hidden.size === 0) return () => {}
  const project = pathToFileURL(`${root}/`).href, warned = new Set<string>()
  process.env = new Proxy(env, {
    get: (target, name) => {
      if (typeof name === "string" && hidden.has(name) && !warned.has(name) && target[name] === undefined) {
        // Who asks: a dependency that looks at every CI's variables is no news.
        const caller = new Error().stack?.split("\n")[2] ?? ""
        if (caller.includes(project) && !caller.includes("/node_modules/")) {
          warned.add(name)
          warn(`${name} is hidden from this workflow's code. ${eventVariables.has(name) ? `Read yield* CI.WorkflowEvent, or add yield* CI.env("${name}") for a command` : `Add yield* CI.env("${name}") to the step`} that needs it.`)
        }
      }
      return target[name as string]
    },
    // Without it, Node.js refuses a new value for a variable that is there.
    set: (target, name, value) => Reflect.set(target, name, value),
  })
  return () => {
    process.env = env
    for (const [name, value] of Object.entries(before)) if (hidden.has(name)) env[name] ??= value; else if (Object.hasOwn(constantEnvironment, name)) env[name] = value
    hidden.clear()
  }
}

const watched = new WeakMap<object, Event>()

/** The event as a step or a workflow sees it: `read` hears each field it looks at, or "*" for all of them. */
export const watchEvent = (event: Event, read: (field: string) => void): Event => {
  const seen = new Proxy(event, {
    get: (target, name) => {
      if (typeof name === "string") read(name)
      return Reflect.get(target, name)
    },
    has: (target, name) => {
      if (typeof name === "string") read(name)
      return Reflect.has(target, name)
    },
    getOwnPropertyDescriptor: (target, name) => {
      if (typeof name === "string") read(name)
      return Reflect.getOwnPropertyDescriptor(target, name)
    },
    ownKeys: target => {
      read("*")
      return Reflect.ownKeys(target)
    },
  })
  watched.set(seen, event)
  return seen
}

/** The event itself, for Effect CI's own use. */
export const unwatched = (event: Event): Event => watched.get(event) ?? event

/** The fields a condition compares. */
export const conditionFields = (condition: Condition): ReadonlyArray<string> =>
  condition._tag === "event" ? ["_tag"] : condition._tag === "ref" ? ["ref"]
    : condition._tag === "not" ? conditionFields(condition.condition) : condition.conditions.flatMap(conditionFields)

/** Tells the host which of the variables it gives a run an event field came from. */
export const reportField = (field: string): void => {
  // The host knows whether it set a secret.
  if (field.startsWith(whetherSet)) return
  const from = isCompared(field) ? [field] : field === "_tag" ? ["EFFECT_CI_EVENT"] : field === "ref" ? ["GITHUB_REF"]
    : ["EFFECT_CI_EVENT", "GITHUB_REF", "EFFECT_CI_EVENT_PAYLOAD", "EFFECT_CI_REVISION"]
  for (const name of from) readVariables.add(name)
}

/** Fields whose values are no secret, so their hash may be guessed: a cache restored on another machine still matches. */
const open = /^(_tag|ref|sha|EFFECT_CI_EVENT|EFFECT_CI_REVISION|EFFECT_CI_BASE_REVISION|GITHUB_\w+)$/

/** What `event` has in `field` (or a variable's value), as a hash. */
const digest = (event: Event, field: string): string => {
  const value = field.startsWith(whetherSet) ? givenVariable(field.slice(whetherSet.length)) !== undefined : isCompared(field) ? givenVariable(field)
    : field === "*" ? event : (event as unknown as Record<string, unknown>)[field]
  const text = JSON.stringify(value) ?? ""
  return open.test(field) ? createHash("sha256").update(text).digest("hex") : Trace.keyed(text)
}

/** The fields a step used and what they were, for its record. */
export const recordEvent = (event: Event, fields: Iterable<string>): Record<string, string> =>
  Object.fromEntries([...new Set(fields)].sort().map(field => [field, digest(event, field)]))

/** The first field that isn't what the recorded step used. */
export const changedField = (event: Event, recorded: Readonly<Record<string, string>>): string | undefined =>
  Object.keys(recorded).find(field => recorded[field] !== digest(event, field))
