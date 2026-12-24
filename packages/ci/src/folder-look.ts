/**
 * Looks at the files of a host's checkout, for folder-files.ts. A host traces the CLI, and whatever it looked at would count as an
 * input of the check: any change would run it again. So a helper beside the trace looks (folder-look-main.ts), and the CLI asks it over
 * two named pipes. Nobody asks in a check whose steps can't clash, and then the helper's Node.js never starts.
 */
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { closeSync, constants, lstatSync, openSync, readdirSync, readFileSync, readlinkSync, readSync, writeSync } from "node:fs"
import { Socket } from "node:net"
import { join, relative } from "node:path"

/** What a file holds, by its hash, whether it may be run, or where a link leads. Null: it is gone. */
export type Content = string | null
/** `files`: what these hold. `made`: every file no commit has. `changed`: what was written since the last look; the first one, since `since`. */
export type Ask = { readonly root: string } & ({ readonly files: ReadonlyArray<string> } | { readonly made: true } | { readonly changed: true; readonly since: number }
  /** What was written since then, or isn't as the commit has it. The next look at what changed still tells it. */
  | { readonly touched: true; readonly since: number })
export type Look = (ask: Ask) => Promise<ReadonlyArray<readonly [file: string, content: Content]>>

/** Dependencies, Git's own and Effect CI's own. Files generated into node_modules aren't looked at (WORKFLOW.md). */
export const unseen = (path: string): boolean => /(^|\/)(node_modules|\.git|\.effect-ci)(\/|$)/.test(path)

const hashOf = (path: string): string => {
  const hash = createHash("sha1"), file = openSync(path, "r"), part = Buffer.allocUnsafe(1 << 20)
  try { for (let read; (read = readSync(file, part)) > 0;) hash.update(part.subarray(0, read)) } finally { closeSync(file) }
  return hash.digest("hex")
}
const contentOf = (path: string): Content => {
  try {
    const stat = lstatSync(path)
    return stat.isSymbolicLink() ? `-> ${readlinkSync(path)}` : stat.isFile() ? `${hashOf(path)}${stat.mode & 0o111 ? " x" : ""}` : null
  } catch { return null }
}

export const makeLook = (): Look => {
  let last: ReadonlyMap<string, string> | undefined
  return async (ask) => {
    const of = (files: ReadonlyArray<string>) => files.map(file => [file, contentOf(join(ask.root, file))] as const)
    if ("files" in ask) return of(ask.files)
    if ("made" in ask) return of(execFileSync("git", ["-C", ask.root, "ls-files", "--others", "--exclude=node_modules", "--exclude=.effect-ci", "-z"], { encoding: "utf8", maxBuffer: 2 ** 28 })
      .split("\0").filter(file => file && !unseen(file)))
    const now = new Map<string, string>(), changed: Array<string> = [], before = "touched" in ask ? undefined : last
    const visit = (folder: string): void => {
      let entries
      try { entries = readdirSync(folder, { withFileTypes: true }) } catch { return }
      for (const entry of entries) {
        if (unseen(entry.name)) continue
        const path = join(folder, entry.name)
        if (entry.isDirectory()) visit(path)
        else if (entry.isFile() || entry.isSymbolicLink()) try {
          // The change time: `cp -p` and `tar` keep the other one.
          const { ctimeMs, size, ino } = lstatSync(path), file = relative(ask.root, path), stamp = `${ctimeMs} ${size} ${ino}`
          now.set(file, stamp)
          // The file system's clock is a little behind.
          if (before ? before.get(file) !== stamp : ctimeMs >= ask.since - 50) changed.push(file)
        } catch { /* It is gone. */ }
      }
    }
    visit(ask.root)
    if ("touched" in ask) return of([...changed, ...execFileSync("git", ["-C", ask.root, "diff", "--no-ext-diff", "--no-renames", "--name-only", "-z", "HEAD"], { encoding: "utf8", maxBuffer: 2 ** 28 }).split("\0").filter(Boolean)])
    const gone = last ? [...last.keys()].filter(file => !now.has(file)) : []
    last = now
    return of([...changed, ...gone])
  }
}

/** The helper's own end: answers one line with one line, until the CLI is gone. */
export const answerLooks = async (folder: string): Promise<void> => {
  const look = makeLook(), asks = openSync(join(folder, "ask"), "r"), answers = openSync(join(folder, "answer"), "w"), part = Buffer.allocUnsafe(1 << 16)
  let text = ""
  for (let read; (read = readSync(asks, part)) > 0;) {
    text += part.toString("latin1", 0, read)
    for (let end; (end = text.indexOf("\n")) >= 0;) {
      const line = Buffer.from(text.slice(0, end), "latin1").toString("utf8")
      text = text.slice(end + 1)
      let answer: unknown
      try { answer = await look(JSON.parse(line) as Ask) } catch (error) { answer = { error: String(error) } }
      const all = Buffer.from(`${JSON.stringify(answer)}\n`)
      for (let at = 0; at < all.length;) at += writeSync(answers, all, at)
    }
  }
}

/** The host's helper in `folder`. It waits for the first line, then starts. */
export const askHelper = (folder: string, patience = 120_000): Look => {
  // Both ways, so that neither open waits for the other end.
  const flags = constants.O_RDWR | constants.O_NONBLOCK
  let ends: { readonly asks: Socket; readonly answers: Socket } | undefined, waiting = Promise.resolve() as Promise<unknown>
  const one = (ask: Ask) => new Promise<ReadonlyArray<readonly [string, Content]>>((resolve, reject) => {
    if (!ends) {
      ends = { asks: new Socket({ fd: openSync(join(folder, "ask"), flags), readable: false, writable: true }), answers: new Socket({ fd: openSync(join(folder, "answer"), flags), readable: true, writable: false }) }
      ends.asks.write("start\n")
    }
    const { asks, answers } = ends, parts: Array<Buffer> = []
    const end = (then: () => void) => {
      clearTimeout(late)
      answers.off("data", heard); answers.off("error", failed); asks.off("error", failed)
      // Nothing here may keep the CLI from ending.
      answers.pause(); asks.unref(); answers.unref()
      then()
    }
    const failed = (error: Error) => end(() => reject(error))
    const late = setTimeout(() => failed(new Error("no answer")), patience)
    const heard = (part: Buffer) => {
      parts.push(part)
      if (part.at(-1) !== 10) return
      end(() => {
        const answer = JSON.parse(Buffer.concat(parts).toString("utf8")) as ReadonlyArray<readonly [string, Content]> | { readonly error: string }
        if ("error" in answer) reject(new Error(answer.error))
        else resolve(answer)
      })
    }
    asks.ref(); answers.ref()
    answers.on("data", heard); answers.once("error", failed); asks.once("error", failed)
    answers.resume()
    asks.write(`${JSON.stringify(ask)}\n`)
  })
  // After one that failed, all do: its late answer would be taken for the next one, and what it saw is lost.
  return ask => { const next = waiting.then(() => one(ask)); waiting = next; next.catch(() => {}); return next }
}
