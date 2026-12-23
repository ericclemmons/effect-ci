// `ci secrets`: what a person types and reads. The secrets themselves are apps/effect-ci/secrets.ts.
import { createInterface } from "node:readline/promises"
import { Writable } from "node:stream"
import { parseArgs } from "node:util"
import type { HostProject } from "@effect-ci/app/host-project"
import type { HostSecret } from "@effect-ci/app/secrets"
import { chooseHost, type HostChoice } from "./project-host.ts"

type Store = Pick<typeof import("@effect-ci/app/secrets"), "listSecrets" | "setSecret" | "removeSecret">

export interface SecretsDependencies {
  readonly store?: Store
  readonly host?: (asked: string | undefined) => HostChoice
  /** The value: typed at a prompt that doesn't show it, or all of stdin. */
  readonly value?: (name: string) => Promise<string>
  readonly log?: (line: string) => void
}

const help = `ci secrets                                         List each secret and where it may go, never its value
ci secrets set <NAME> --host <host> < token.txt    Set or replace one; without a file it asks, hidden
ci secrets remove <NAME>

A step asks for it: yield* CI.env("API_TOKEN"). It gets a placeholder, never the value. On HTTPS
to --host, the host puts the real value in its place: in any header and in the address, never in a
body. Anywhere else it stays a placeholder.

--host <host>            A host it may go to, such as api.example.com (repeatable, required)
--name <host>            The Effect CI host. Default: the one your project is on
--format=text|json       Output format

Secrets belong to the Effect CI host: every project on it can use them. Someone who can push a
branch can make some services show a token.`

const typed = async (name: string) => {
  if (!process.stdin.isTTY) {
    const chunks: Buffer[] = []
    for await (const chunk of process.stdin) chunks.push(chunk as Buffer)
    return Buffer.concat(chunks).toString("utf8")
  }
  process.stderr.write(`${name} (hidden): `)
  const terminal = createInterface({ input: process.stdin, output: new Writable({ write: (_chunk, _encoding, done) => done() }), terminal: true })
  terminal.on("SIGINT", () => { process.stderr.write("\n"); process.exit(130) })
  try { return await terminal.question("") } finally { terminal.close(); process.stderr.write("\n") }
}

export const runSecrets = async (args: readonly string[], format: "text" | "json", deps: SecretsDependencies = {}): Promise<void> => {
  const log = deps.log ?? console.log
  const { values, positionals } = parseArgs({ args: [...args], allowPositionals: true, options: {
    host: { type: "string", multiple: true }, name: { type: "string" }, format: { type: "string" }, help: { type: "boolean", short: "h" } } })
  if (values.help) return log(help)
  const [action, name, ...more] = positionals
  if (action !== undefined && !["set", "remove"].includes(action)) throw Error(`ci secrets has set and remove. Alone, it lists them.\n\n${help}`)
  if (action && !name) throw Error(`Which secret? ci secrets ${action} <NAME>${action === "set" ? " --host <host>" : ""}`)
  // Not repeated here either.
  if (more.length || name?.includes("=")) throw Error(`The value never goes on the command line, where your shell keeps it. Nothing was changed.\n  ci secrets set <NAME> --host <host> < token.txt`)
  if (action !== "set" && values.host) throw Error("--host only goes with ci secrets set")
  if (values.name !== undefined && !values.name.trim()) throw Error("--name needs a host name")
  const app = await import("@effect-ci/app/secrets"), store = deps.store ?? app
  const hosts = action === "set" ? app.checkSecret(name!, values.host ?? []) : []
  const project: HostProject & { readonly name: string } = (deps.host ?? (asked => chooseHost(process.cwd(), asked)))(values.name ?? (process.env.EFFECT_CI_WORKER_NAME || undefined))
  if (!project.asked && !project.origin) throw Error("This project has no host yet: none of its Git remotes points at one. Nothing was changed.\nTo set one up: ci setup\nFor a host that is there, add --name <host>.")
  const host = project.name, json = (values.format ?? format) === "json", say = (result: object, text: string) => log(json ? JSON.stringify({ ok: true, command: "secrets", host, ...result }) : text)
  if (action === "set") {
    // Only the line's end: a space may belong to it.
    const value = (await (deps.value ?? typed)(name!)).replace(/(\r?\n)+$/, "")
    app.checkValue(name!, hosts, value)
    const { replaced } = await store.setSecret(host, name!, { value, hosts }, project)
    return say({ set: { name, hosts }, replaced }, `${replaced ? "Replaced" : "Set"} ${name} on ${host}. It goes only to ${hosts.join(" and ")}.\n` +
      `${replaced ? "Runs that are going now, or start in the next few seconds, may still use the old one." : `In a step: yield* CI.env("${name}")`}`)
  }
  if (action === "remove") {
    await store.removeSecret(host, name!, project)
    return say({ removed: name }, `Removed ${name} from ${host}. Steps that ask for it now fail and say so. It still works at the service that gave it to you: cancel it there.`)
  }
  const secrets = await store.listSecrets(host, project)
  say({ secrets }, secretsText(host, secrets))
}

export const secretsText = (host: string, secrets: ReadonlyArray<HostSecret>): string => {
  if (!secrets.length) return `No secrets on ${host}. Set one:\n  ci secrets set API_TOKEN --host api.example.com < token.txt`
  const width = Math.max(...secrets.map(({ name }) => name.length))
  return [...secrets.map(({ name, hosts }) => `${name.padEnd(width)}  ${!hosts ? "?" : hosts.length ? hosts.join(" ") : "not usable, so no step gets it: set it again"}`),
    "", ...(secrets.some(({ hosts }) => !hosts) ? [`?: ${host} didn't tell this computer where it may go.`] : []),
    `Every project on ${host} can use them.`].join("\n")
}
