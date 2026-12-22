/**
 * What a command sees of the environment: PATH, HOME and CI, and the variables its step declares.
 * Anything else that is set stays hidden, so it can't change a result that is reused later. A failing
 * command says which names it didn't get.
 */
import { packageCacheEnvironment } from "./internal.ts"

const always = ["PATH", "HOME", "CI"]

/**
 * What the runner itself needs a command to have, none of it the project's: Vite+'s remote cache, the
 * host's certificate authority (its Containers' HTTPS goes through it) and package caches.
 */
const runner: ReadonlySet<string> = new Set([
  "VP_REMOTE_CACHE", "VP_REMOTE_CACHE_URL", "NODE_EXTRA_CA_CERTS", ...Object.keys(packageCacheEnvironment),
])

/** The tracer's own: without them a trace around this process would miss what its commands read. */
const tracer = /^(FSPY\w*|EFFECT_CI_TRACED|DYLD_INSERT_LIBRARIES|LD_PRELOAD)$/

/** Never worth naming to a user: a shell's bookkeeping and what Effect CI sets for itself. */
const bookkeeping = /^(_|__\w+|PWD|OLDPWD|SHLVL|SHELL|TERM\w*|COLORTERM|USER|LOGNAME|HOSTNAME|TMPDIR|AI_AGENT|EFFECT_CI_(?!EVENT)\w*|VP_\w+|npm_\w+)$/

const passed = (env: NodeJS.ProcessEnv, name: string): boolean =>
  always.includes(name) || runner.has(name) || ((env.FSPY !== undefined || env.EFFECT_CI_TRACED !== undefined) && tracer.test(name))

/** The environment every command starts from, before what its step declares. */
export const baseEnvironment = (env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv =>
  Object.fromEntries(Object.entries(env).filter(([name]) => passed(env, name)))

const listed = 20

/**
 * The line a failed command prints: the variables that are set but it didn't get, first the ones the
 * command or its output names (`mentioned`: there is one). Names only, never a value. Undefined when nothing was hidden.
 */
export const hiddenNote = (declared: Iterable<string>, text: string, env: NodeJS.ProcessEnv = process.env): { readonly text: string; readonly mentioned: boolean } | undefined => {
  const known = new Set(declared)
  const hidden = Object.keys(env).filter(name => env[name] !== undefined && !known.has(name) && !passed(env, name) && !bookkeeping.test(name)).sort()
  if (hidden.length === 0) return undefined
  const mentioned = hidden.filter(name => new RegExp(`(?<![A-Za-z0-9_])${name.replace(/[^\w]/g, "\\$&")}(?![A-Za-z0-9_])`).test(text))
  const names = [...mentioned, ...hidden.filter(name => !mentioned.includes(name))]
  const more = names.length - listed
  return { mentioned: mentioned.length > 0, text: `effect-ci: set, but not declared by this step, so the command didn't get: ${names.slice(0, listed).join(", ")}${more > 0 ? ` and ${more} more` : ""}` }
}
