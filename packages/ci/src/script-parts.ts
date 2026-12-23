/** What is inside a project's command, for `ci profile`: its script's text, and when each command in it ran. */
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { basename, join, relative } from "node:path"
import type { CallScript, ScriptPart } from "./internal.ts"
import { packageScript } from "./vite-plus.ts"

/** Run by the shell itself, so no process shows them. */
const builtins = new Set([":", "[", "cd", "echo", "exit", "export", "false", "printf", "pwd", "set", "test", "true", "umask", "unset"])
/** What follows isn't one command after the other, each a process of its own. */
const reserved = new Set(["!", "{", "}", "case", "do", "done", "elif", "else", "eval", "exec", "fi", "for", "function", "if", "source", ".", "then", "time", "trap", "until", "wait", "while"])

interface Command { readonly text: string; readonly words: ReadonlyArray<string>; readonly shell: boolean; /** The words are what the process gets: no variable or pattern in them. */ readonly literal: boolean; /** What joins it to the next one: `&&`, `||` or `;`. */ readonly then?: string; /** Where the next one starts in the script. */ readonly next: number }

/** The commands of a script that runs one after the other (`a && b; c`). Undefined for anything else: a pipe, `&`, a subshell, a loop. */
export const commandsOf = (script: string): ReadonlyArray<Command> | undefined => {
  const commands: Command[] = []
  let words: string[] = [], word: string | undefined, literal = true, from = 0
  const endWord = () => { if (word !== undefined) words.push(word); word = undefined }
  const endCommand = (at: number, then?: string): boolean => {
    endWord()
    const text = script.slice(from, at).trim()
    const program = words.findIndex(each => !/^[A-Za-z_]\w*=/.test(each)), own = program < 0 ? [] : words.slice(program)
    if (!text || own.length && reserved.has(own[0]!)) return false
    commands.push({ text, words: own, shell: !own.length || builtins.has(own[0]!), literal, next: at + (then?.length ?? 0), ...(then ? { then } : {}) })
    words = []; literal = true
    return true
  }
  for (let at = 0; at < script.length; at++) {
    const char = script[at]!
    if (char === "'") {
      const end = script.indexOf("'", at + 1)
      if (end < 0) return undefined
      word = (word ?? "") + script.slice(at + 1, end); at = end
    } else if (char === '"') {
      word ??= ""
      for (at++; script[at] !== '"'; at++) {
        if (at >= script.length || script[at] === "`" || script[at] === "$" && script[at + 1] === "(") return undefined
        if (script[at] === "$") literal = false
        if (script[at] === "\\" && /["\\$`]/.test(script[at + 1] ?? "")) at++
        word += script[at]
      }
    } else if (char === "\\") {
      if (script[at + 1] === undefined || script[at + 1] === "\n") return undefined
      word = (word ?? "") + script[++at]
    } else if (char === ";" || script.startsWith("&&", at) || script.startsWith("||", at)) {
      if (!endCommand(at, char === ";" ? char : char + char)) return undefined
      if (char !== ";") at++
      from = at + 1
    } else if (/[|&()<>`\n#]/.test(char) || char === "$" && script[at + 1] === "(") return undefined
    else if (/\s/.test(char)) endWord()
    else { if (/[$*?[~{]/.test(char)) literal = false; word = (word ?? "") + char }
  }
  return script.slice(from).trim() && !endCommand(script.length) ? undefined : commands.length ? commands : undefined
}

/** Whether a process with this command line is that command. */
const is = (line: string, { words: [program, ...args], literal }: Command) => {
  if (!literal || !program) return false
  const rest = args.length ? ` ${args.join(" ")}` : ""
  if (!line.endsWith(rest)) return false
  // `vp build` is `node …/vite-plus-core/dist/vite/bin/vite.js build`.
  if (program === "vp" && args.length && line.includes("/vite-plus")) return true
  // `tsc` is `node …/typescript/bin/tsc`, `astro` is `node …/astro.js`.
  return line.slice(0, line.length - rest.length).split(" ").slice(0, 3).some(word => basename(word).replace(/\.[cm]?js$/, "") === basename(program))
}

/** A process the script's shell started: what its command line was at any time. */
export interface Ran { readonly lines: ReadonlyArray<string>; readonly start: number; readonly end: number }

/** The script's commands with the times of the processes that ran them. One without a time was too short to be seen, never started, or can't be told apart. */
export const partsOf = (commands: ReadonlyArray<Command>, ran: ReadonlyArray<Ran>, oneEach: boolean): ReadonlyArray<ScriptPart> => {
  const own = commands.filter(command => !command.shell), times = new Map<Command, Ran>()
  // A shell that got to the end started one process for each, in this order: when all were seen, no name is needed.
  if (oneEach && ran.length === own.length) own.forEach((command, at) => times.set(command, ran[at]!))
  else {
    let next = 0
    for (const each of ran) {
      const left = own.slice(next).filter(command => each.lines.some(line => is(line, command)))
      if (left.length !== 1) continue
      times.set(left[0]!, each)
      next = own.indexOf(left[0]!) + 1
    }
  }
  return commands.map(command => { const time = times.get(command); return { name: command.text, ...(time ? { start: time.start, end: time.end } : {}) } })
}

/** What the follower is asked: the script's words, and the Vite+ task's name where Vite+ runs it. */
interface Asked { readonly id: number; readonly pid: number; readonly text: string; readonly name?: string | undefined }
interface Answer { readonly id: number; readonly ran: ReadonlyArray<Ran>; /** Vite+ was the shell. */ readonly vitePlus: boolean }
interface Port { on(event: "message", listener: (message: Asked | { readonly stop: number }) => void): void; postMessage(answer: Answer): void }

/**
 * Finds the shell that runs a script below a process, and follows what it starts, one after the other. It only looks from
 * outside: nothing of the command changes. Asking for every process is slow on macOS (12 ms), so it does only while it waits
 * for the next one; whether the ones it knows still run costs nothing.
 *
 * Its source runs in a thread of its own: `ci` hashes files beside a running command, and would look too late. So it uses nothing from outside itself.
 */
const follower = (port: Port, { execFile }: Pick<typeof import("node:child_process"), "execFile">, { readFileSync, readdirSync }: Pick<typeof import("node:fs"), "readFileSync" | "readdirSync">) => {
  const linux = process.platform === "linux"
  const ps = (...args: ReadonlyArray<string>) => new Promise<ReadonlyArray<{ readonly pid: number; readonly line: string }>>(resolve => {
    execFile("/bin/ps", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }, (_, stdout) => resolve((stdout ?? "").split("\n").flatMap(text => { const [, pid, line] = /^\s*(\d+)\s+(.*?)\s*$/.exec(text) ?? []; return pid ? [{ pid: Number(pid), line: line! }] : [] })))
  })
  /** Each process's command line, its words joined by spaces. */
  const linesOf = async (pids: ReadonlyArray<number>) => !pids.length ? [] : linux
    ? pids.flatMap(pid => { try { return [{ pid, line: readFileSync(`/proc/${pid}/cmdline`, "utf8").replace(/\0$/, "").replaceAll("\0", " ") }] } catch { return [] } })
    : ps("-ww", "-o", "pid=,command=", "-p", pids.join(","))
  /** Every process a process started and that still runs. */
  const childrenNow = async (): Promise<(pid: number) => ReadonlyArray<number>> => {
    if (linux) return pid => { try { return readdirSync(`/proc/${pid}/task`).flatMap(task => readFileSync(`/proc/${pid}/task/${task}/children`, "utf8").split(" ").filter(Boolean).map(Number)) } catch { return [] } }
    const all = await ps("-axo", "pid=,ppid=")
    return pid => all.filter(({ line }) => Number(line) === pid).map(each => each.pid)
  }
  const below = (pid: number, children: (pid: number) => ReadonlyArray<number>): ReadonlyArray<number> => children(pid).flatMap(child => [child, ...below(child, children)])
  const lives = (pid: number) => { try { process.kill(pid, 0); return true } catch { return false } }
  const stops = new Map<number, () => void>()
  const follow = async ({ id, pid: root, text, name }: Asked) => {
    const seen = new Map<number, { readonly lines: Set<string>; readonly start: number; end?: number }>(), began = Date.now()
    let over = false, wake = () => {}, shell: number | undefined, vitePlus = false
    const pause = (ms: number) => over ? undefined : new Promise<void>(resolve => { const timer = setTimeout(resolve, ms); wake = () => { clearTimeout(timer); resolve() } })
    stops.set(id, () => { over = true; wake() })
    try {
      // Vite+ is the shell of the scripts it runs.
      const isVitePlus = (line: string) => name !== undefined && /\/(?:vp|vite-plus)(?:\.js)? run (?:.* )?/.test(line) && line.endsWith(` ${name}`)
      const isShell = (line: string) => /^(?:\S*\/)?(?:ba|da|a|k|z)?sh /.test(line) ? line.endsWith(text) : isVitePlus(line)
      // Package managers take a moment to start it.
      const find = async () => {
        for (let wait = 30; !over && shell === undefined && lives(root) && Date.now() - began < 10_000; wait = Math.min(200, wait * 1.3)) {
          const children = await childrenNow()
          // The innermost: a shell around it may have the same words at its end.
          for (const { pid, line } of await linesOf([root, ...below(root, children)])) if (isShell(line)) { shell = pid; vitePlus = isVitePlus(line) }
          if (shell === undefined) await pause(wait)
        }
      }
      await find()
      for (let wait = 10; !over && shell !== undefined && (lives(shell) || !seen.size);) {
        const at = Date.now(), children = (await childrenNow())(shell), fresh = children.filter(pid => !seen.has(pid))
        // A command looks like its shell until it starts its own program: then what was found was the command, not the shell.
        if (!seen.size && !(await linesOf([shell])).some(({ line }) => isShell(line))) { shell = undefined; await find(); continue }
        for (const pid of fresh) seen.set(pid, { lines: new Set(), start: at })
        wait = fresh.length ? 10 : Math.min(100, wait * 1.5)
        for (const { pid, line } of await linesOf(children)) seen.get(pid)?.lines.add(line)
        const running = () => children.filter(pid => { const alive = lives(pid); if (!alive) seen.get(pid)!.end ??= Date.now(); return alive })
        // Its line once more: a process has its shell's until it starts its own program.
        if (fresh.length && running().length) { await pause(30); for (const { pid, line } of await linesOf(running())) seen.get(pid)?.lines.add(line) }
        if (!children.length) await pause(wait)
        else while (!over && running().length === children.length) await pause(10)
      }
    } catch { /* Only for people. */ }
    while (!over) await pause(1000)
    const ended = Date.now()
    port.postMessage({ id, vitePlus, ran: [...seen.values()].map(({ lines, start, end }) => ({ lines: [...lines], start, end: end ?? ended })) })
    stops.delete(id)
  }
  port.on("message", message => { if ("stop" in message) stops.get(message.stop)?.(); else void follow(message) })
}

/** The thread, once for this process, and who waits for its answers. */
const asked = new Map<number, (answer: Answer | undefined) => void>()
let thread: import("node:worker_threads").Worker | undefined, asks = 0, gone = false
const startThread = () => {
  // Loaded only here: this module is also in Workers, which have no threads.
  const { Worker } = process.getBuiltinModule("node:worker_threads")
  // A bundler may name functions through `__name`.
  const started = new Worker(`const __name = value => value; (${String(follower)})(require("node:worker_threads").parentPort, require("node:child_process"), require("node:fs"))`, { eval: true, execArgv: [], env: {} })
  // It broke: from now on nobody waits for it.
  const none = () => { gone = true; for (const answer of asked.values()) answer(undefined); asked.clear() }
  started.on("message", (answer: Answer) => asked.get(answer.id)?.(answer)).on("error", none).on("exit", none).unref()
  return started
}
const follow = (pid: number, text: string, name: string | undefined) => {
  const id = asks++, worker = thread ??= startThread(), answer = new Promise<Answer | undefined>(resolve => { asked.set(id, resolve) })
  worker.postMessage({ id, pid, text, name } satisfies Asked)
  return async () => {
    if (gone) return undefined
    worker.postMessage({ stop: id })
    // Never holds a run up: it answers in milliseconds, or not at all.
    const late = setTimeout(() => asked.get(id)?.(undefined), 500)
    try { return await answer } finally { clearTimeout(late); asked.delete(id) }
  }
}

/** What `command` runs in `cwd`, and `follow` for the process that runs it: its end gives the script with its commands' times.
 * Nothing of a process's own command line gets out, as it may hold a variable's value: the names are the script's, as it is written. */
export const scriptOf = (root: string, cwd: string, command: string): { readonly follow: (pid: number) => (passed: boolean) => Promise<CallScript> } | undefined => {
  const name = packageScript(cwd, command)
  const text = name === undefined ? command : (JSON.parse(readFileSync(join(cwd, "package.json"), "utf8")) as { scripts: Record<string, string> }).scripts[name]!
  const commands = commandsOf(text), several = commands && commands.length > 1
  if (name === undefined && !several) return undefined
  const script = { text, ...(name === undefined ? {} : { file: relative(root, join(cwd, "package.json")) }) }
  return { follow: pid => {
    if (!several) return async () => script
    const ended = follow(pid, text, name)
    return async passed => { const answer = await ended(); return { ...script, ...(answer ? { parts: partsOf(commands, answer.ran, passed && !answer.vitePlus) } : {}) } }
  } }
}

/** What a push runs of a project without a ci.ts. */
export const usualScripts = (scripts: Readonly<Record<string, unknown>> | undefined): ReadonlyArray<string> =>
  ["check", "lint", "test", "build"].filter(name => typeof scripts?.[name] === "string")

/** A script that starts with others: `npm run build && cf deploy` is the step `build`, then `cf deploy`. */
export interface ScriptChain {
  /** The names it starts with, each once the one before it passed. */
  readonly first: ReadonlyArray<string>
  /** Who runs them, as the script says it. */
  readonly manager: string
  /** What is left of it. Empty when it only starts others. */
  readonly rest: string
  readonly script: string
}

/**
 * The scripts that start with other steps. Only what is certain: every command joined by `&&`, and the first ones exactly
 * `npm run <name>` or `pnpm run <name>`. A script with its own `pre` or `post` script stays whole.
 *
 * A step runs once in a run. So one after the first counts only when nothing else asks for it, or for what it needs: in
 * `npm run clean && npm run build`, a `build` that also ran beside `clean` wouldn't be the one the script means.
 */
export const scriptChains = (scripts: Readonly<Record<string, string>>, tasks: Readonly<Record<string, ReadonlyArray<string>>>, asked: ReadonlyArray<string>): Readonly<Record<string, ScriptChain>> => {
  const has = (name: string) => Object.hasOwn(scripts, name)
  const found = new Map<string, { readonly manager: string; readonly names: ReadonlyArray<string>; readonly commands: ReadonlyArray<Command>; readonly script: string }>()
  for (const [name, script] of Object.entries(scripts)) {
    const commands = has(`pre${name}`) || has(`post${name}`) ? undefined : commandsOf(script)
    if (!commands || commands.some(({ then }) => then !== undefined && then !== "&&") || commands.at(-1)!.then) continue
    const names: string[] = []
    let manager = ""
    for (const { text } of commands) {
      const [, runner, other] = /^(npm|pnpm) run ([\w:.-]+)$/.exec(text) ?? []
      if (!runner || !other || !has(other) || manager && manager !== runner) break
      manager = runner
      names.push(other)
    }
    if (manager) found.set(name, { manager, names, commands, script })
  }
  const needs = (name: string) => [...found.get(name)?.names ?? [], ...tasks[name] ?? []]
  const below = (from: string, all = new Set<string>()) => { if (!all.has(from)) { all.add(from); for (const other of needs(from)) below(other, all) } return all }
  const reached = new Set(asked.flatMap(name => [...below(name)]))
  const chains: Record<string, ScriptChain> = {}
  for (const [name, { manager, names, commands, script }] of found) {
    const alone = (other: string, at: number) => {
      const own = below(other)
      return names.indexOf(other) === at && names.lastIndexOf(other) === at && ![...own].some(each => asked.includes(each) ||
        [...reached].some(user => !own.has(user) && needs(user).includes(each) && !(user === name && each === other)))
    }
    let count = 0
    while (count < names.length && !below(names[count]!).has(name) && (count === 0 || alone(names[count]!, count))) count++
    if (count) chains[name] = { first: names.slice(0, count), manager, rest: script.slice(commands[count - 1]!.next).trim(), script }
  }
  return chains
}

/** Whether a package manager's settings (`.npmrc`, `pnpm-workspace.yaml`) may give scripts another shell than `sh`. */
export const setsShell = (settings: string): boolean => /script-?shell|shell-?emulator/i.test(settings)

const quoted = (text: string) => `'${text.replaceAll("'", "'\\''")}'`

/**
 * What is left of a script whose first commands already ran. The package manager itself starts it, so it has the
 * environment, folder and exit code it has in the script: it is given a shell that leaves out what ran.
 */
export const restCommand = (folder: string, name: string, { manager, script, rest }: ScriptChain): { readonly command: string; readonly file: string; readonly text: string } => {
  // A package.json that changed since runs as it is now.
  const text = `#!/bin/sh\nunset npm_config_script_shell pnpm_config_script_shell\n[ "$2" = ${quoted(script)} ] || exec sh "$@"\nexec sh -c ${quoted(rest)}\n`
  const file = join(folder, `rest-${createHash("sha256").update(text).digest("hex").slice(0, 16)}.sh`)
  return { file, text, command: manager === "npm" ? `npm run ${name} --script-shell=${quoted(file)}` : `pnpm --config.script-shell=${quoted(file)} run ${name}` }
}
