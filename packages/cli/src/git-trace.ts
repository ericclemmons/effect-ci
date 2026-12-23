import { execFile } from "node:child_process"
import { closeSync, constants, mkdtempSync, openSync, rmSync, writeSync } from "node:fs"
import { Socket } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"

/** Makes the pipe `$0`, unless a push from here runs a hook of the user's. Git hands its variables on to a hook and to all
 * that leaves running, and Git without its trace's file prints a warning. So such a push isn't traced at all. */
const prepare = `git config --name-only --get-regexp '^hook[.]' >/dev/null & configured=$!
hooks=$(git rev-parse --git-path hooks) && [ ! -e "$hooks/pre-push" ] && [ ! -e "$hooks/reference-transaction" ] && ! wait $configured && exec mkfifo -m 600 "$0"`

/** What is written after Git's last line. */
const end = "end of the trace"

export interface GitTrace {
  readonly environment: NodeJS.ProcessEnv
  /** Git ended: what it still wrote is read, and nothing waits for a program it left running. */
  readonly close: () => Promise<void>
}

/** Git's own traces of a push, line by line: its HTTP headers without bodies, and its events. Each Git process opens the
 * pipe by its path, so no program it starts gets a descriptor. Nothing is on disk. Undefined where that could disturb. */
export const traceGit = async (root: string, env: NodeJS.ProcessEnv, take: (line: string) => void): Promise<GitTrace | undefined> => {
  if (process.platform === "win32" || Object.keys(env).some(name => /^GIT_(TRACE|CURL_VERBOSE)/.test(name))) return undefined
  const folder = mkdtempSync(join(tmpdir(), "effect-ci-push-")), path = join(folder, "trace")
  const remove = () => { process.removeListener("exit", remove); rmSync(folder, { recursive: true, force: true }) }
  process.on("exit", remove)
  try {
    if (!await new Promise<boolean>(done => { execFile("/bin/sh", ["-c", prepare, path], { cwd: root }, error => done(!error)) })) { remove(); return undefined }
    const from = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK)
    // Held until Git ends, so the pipe doesn't end between two of its processes.
    const held = openSync(path, constants.O_WRONLY | constants.O_NONBLOCK)
    const pipe = new Socket({ fd: from, readable: true, writable: false }).setEncoding("utf8")
    let rest = ""
    pipe.on("data", (chunk: string) => {
      const lines = (rest + chunk).split("\n")
      rest = lines.pop()!
      for (const line of lines) if (line === end) pipe.destroy(); else take(line)
    }).on("error", () => {})
    const ended = new Promise<void>(done => pipe.once("close", () => done()))
    return {
      environment: { ...env, GIT_TRACE_CURL: path, GIT_TRACE_CURL_NO_DATA: "1", GIT_TRACE_REDACT: "1", GIT_TRACE2_EVENT: path },
      close: async () => {
        remove()
        // Not the pipe's own end: `git credential-cache` leaves a daemon that keeps it open.
        try { writeSync(held, `\n${end}\n`) } catch { /* It is full: the time below ends it. */ }
        closeSync(held)
        const late = setTimeout(() => pipe.destroy(), 100)
        await ended
        clearTimeout(late)
      },
    }
  } catch { remove(); return undefined }
}
