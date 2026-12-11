/** The files a Dockerfile's `COPY`/`ADD` read from its build context: with the
 * Dockerfile, they are what an image is built from, so `imageName` hashes them
 * too. A Dockerfile that copies `pnpm-lock.yaml` gets a new name when the
 * lockfile changes; one that copies nothing keeps its Dockerfile-only name.
 *
 * Prototype limits: sources are plain paths, directories or `*`/`?`/`[]`
 * globs; `.dockerignore` lines are globs (no `!` exceptions); remote `ADD`
 * URLs and heredocs are already Dockerfile text. */
import { existsSync, globSync, readdirSync, readFileSync, statSync } from "node:fs"
import { join, matchesGlob, relative, sep } from "node:path"

/** Logical lines: comments dropped, `\` continuations joined. */
const instructions = (dockerfile: string): ReadonlyArray<string> => {
  const lines: Array<string> = []
  let current = ""
  for (const raw of dockerfile.split(/\r?\n/)) {
    const line = raw.trimStart()
    if (current === "" && (line === "" || line.startsWith("#"))) continue
    if (current !== "" && line.startsWith("#")) continue
    if (/\\\s*$/.test(line)) { current += line.replace(/\\\s*$/, " "); continue }
    lines.push(current + line)
    current = ""
  }
  if (current) lines.push(current)
  return lines
}

/** The build-context sources one `COPY`/`ADD` names; none for `--from`, heredocs and URLs. */
export const contextSources = (dockerfile: string): ReadonlyArray<string> => {
  const sources: Array<string> = []
  for (const line of instructions(dockerfile)) {
    const match = /^(COPY|ADD)\s+(.*)$/i.exec(line)
    if (!match) continue
    let rest = match[2]!.trim()
    const flags: Array<string> = []
    while (rest.startsWith("--")) {
      const [flag] = rest.split(/\s+/, 1)
      flags.push(flag!)
      rest = rest.slice(flag!.length).trimStart()
    }
    if (flags.some(flag => /^--from=/i.test(flag)) || rest.includes("<<")) continue
    let args: ReadonlyArray<string>
    if (rest.startsWith("[")) {
      try { args = JSON.parse(rest) as ReadonlyArray<string> } catch { continue }
    } else args = rest.split(/\s+/)
    for (const source of args.slice(0, -1))
      if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(source) && !source.startsWith("git@")) sources.push(source)
  }
  return sources
}

const posix = (path: string) => path.split(sep).join("/")

/** Each context file the Dockerfile reads, relative to `context`, with its
 * content; a source that matches nothing is listed with no content. */
export const imageInputs = (dockerfile: string, context: string): ReadonlyArray<readonly [string, Uint8Array | undefined]> => {
  const ignoreFile = join(context, ".dockerignore")
  const ignored = existsSync(ignoreFile)
    ? readFileSync(ignoreFile, "utf8").split(/\r?\n/).map(line => line.trim().replace(/^\/+|\/+$/g, ""))
      .filter(line => line && !line.startsWith("#") && !line.startsWith("!"))
    : []
  const isIgnored = (path: string) => ignored.some(pattern => matchesGlob(path, pattern) || matchesGlob(path, `${pattern}/**`))
  const files = new Map<string, Uint8Array | undefined>()
  const add = (path: string) => {
    if (isIgnored(path) || files.has(path)) return
    const absolute = join(context, path)
    if (statSync(absolute).isDirectory()) {
      for (const entry of readdirSync(absolute)) add(path === "." ? entry : `${path}/${entry}`)
    } else files.set(path, readFileSync(absolute))
  }
  for (const source of contextSources(dockerfile)) {
    const pattern = source.replace(/^\.?\/+/, "") || "."
    const matches = /[*?[]/.test(pattern) ? globSync(pattern, { cwd: context }).map(posix) : existsSync(join(context, pattern)) ? [pattern] : []
    const inside = matches.filter(path => !posix(relative(context, join(context, path))).startsWith(".."))
    if (!inside.length) files.set(`${pattern}`, undefined)
    for (const path of inside) add(path === "" ? "." : path)
  }
  return [...files].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
}
