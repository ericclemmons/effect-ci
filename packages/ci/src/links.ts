import type { lstatSync, readlinkSync } from "node:fs"

/**
 * Where a path leads, as the operating system follows it: the real path, and what it goes through to get
 * there (each link, and each folder a `..` leaves). A trace names a path as the program wrote it, while a
 * commit changes real files and links, so nothing compares a traced path before this.
 *
 * A link may be gone or lead elsewhere by the time anyone looks, so `made` says what a trace saw: each link the
 * command made and the text in it, and what it moved. `paths` is everywhere the path may have led while it ran;
 * `path` is where it leads now. `known` are the links that were there before, which a moved folder takes along.
 *
 * Hosts run it in a check's Container as its own source text (@effect-ci/cloudflare `trace-links.ts`):
 * it uses nothing but its arguments.
 */
export function linkFollower(fs: { readonly lstatSync: typeof lstatSync; readonly readlinkSync: typeof readlinkSync }, made: { readonly links?: ReadonlyArray<readonly [string, string]>; readonly moves?: ReadonlyArray<readonly [string, string]> } = {}, known: ReadonlyArray<readonly [string, string]> = []): (path: string) => { readonly path: string; readonly paths: ReadonlyArray<string>; readonly through: ReadonlyArray<string> } {
  const targets = new Map<string, string | undefined>()
  const linked = (path: string) => {
    // Below a file there is nothing: programs look for a tsconfig.json there.
    try { return fs.lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() } catch (error) { if ((error as { code?: unknown }).code !== "ENOTDIR") throw error }
  }
  const named = (to: string) => { if (to.includes("\uFFFD")) throw new Error("a link leads to a name that isn't UTF-8"); return to }
  const target = (path: string): string | undefined => {
    if (!targets.has(path)) targets.set(path, linked(path) ? named(fs.readlinkSync(path, "utf8")) : undefined)
    return targets.get(path)
  }
  const above = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf("/"))), last = (path: string) => path.slice(path.lastIndexOf("/"))
  /** Where each folder leads: many paths are in the same one. */
  type Reached = { readonly at: string; readonly through: ReadonlyArray<string>; readonly links: number }
  const reached = new Map<string, Reached>([["", { at: "", through: [], links: 0 }]])
  const reach = (path: string): Reached => {
    const known = reached.get(path)
    if (known) return known
    const folder = reach(above(path)), through = [...folder.through], rest = [path.slice(path.lastIndexOf("/") + 1)]
    let { at, links } = folder
    while (rest.length > 0) {
      const name = rest.pop()!
      if (name === "" || name === ".") continue
      if (name === "..") {
        if (at) through.push(at)
        at = above(at)
        continue
      }
      const next = `${at}/${name}`, to = target(next)
      if (to === undefined) {
        at = next
        continue
      }
      through.push(next)
      if (++links > 40) throw new Error(`${path} leads to itself`)
      if (to.startsWith("/")) at = ""
      rest.push(...to.split("/").reverse())
    }
    const led = { at, through, links }
    reached.set(path, led)
    return led
  }
  const now = (path: string) => { const { at, through } = reach(path); return { path: at || "/", through } }
  // What the command's own links led to, by the link's real path.
  let own = new Map<string, Set<string>>(), folders = new Map<string, ReadonlySet<string>>()
  /** Everywhere `path` below the real folder `from` may have led. */
  const walk = (from: string, path: string): Set<string> => {
    const found = new Set<string>(), seen = new Set<string>(), next: Array<readonly [string, ReadonlyArray<string>]> = [[from, path.split("/")]]
    for (let step = next.pop(); step; step = next.pop()) {
      const [at, names] = step, state = `${at}//${names.join("/")}`
      if (seen.has(state)) continue
      if (seen.size > 1000) throw new Error(`${path} may lead to too many places`)
      seen.add(state)
      const first = names.findIndex(name => name !== "" && name !== ".")
      if (first < 0) { found.add(at); continue }
      const rest = names.slice(first + 1)
      if (names[first] === "..") { next.push([above(at), rest]); continue }
      const entry = `${at}/${names[first]}`, to = target(entry), led = own.get(entry)
      if (to === undefined || led) next.push([entry, rest])
      for (const one of new Set([...to === undefined ? [] : [to], ...led ?? []])) next.push([one.startsWith("/") ? "" : at, [...one.split("/"), ...rest]])
    }
    return found
  }
  const everywhere = (path: string): ReadonlySet<string> => {
    if (path === "") return new Set([""])
    const folder = above(path)
    let found = folders.get(folder)
    if (!found) folders.set(folder, found = everywhere(folder))
    return new Set([...found].flatMap(from => [...walk(from, last(path))]))
  }
  const whole = (path: string) => { while (path.endsWith("/")) path = path.slice(0, -1); return path }
  const links = (made.links ?? []).map(([path, to]) => [whole(path), to] as const), moves = (made.moves ?? []).map(([from, to]) => [whole(from), whole(to)] as const)
  // A link may be in a folder that another one led to, or that was moved: until nothing new is found.
  for (let count = -1, size = 0, round = 0; (links.length > 0 || (moves.length > 0 && known.length > 0)) && size !== count; round++) {
    if (round > 10) throw new Error("its links lead into each other")
    count = size
    folders = new Map()
    const found = new Map([...own].map(([path, led]) => [path, new Set(led)]))
    const add = (path: string, to: string) => {
      const led = found.get(path) ?? new Set()
      if (!led.has(to)) size++
      found.set(path, led.add(to))
    }
    for (const [path, to] of links) for (const folder of everywhere(above(path))) add(folder + last(path), to)
    for (const [from, to] of moves) for (const folder of everywhere(above(from))) {
      const old = `${folder + last(from)}/`
      for (const [path, led] of [...known.map(([path, to]) => [path, [to]] as const), ...own]) if (path.startsWith(old))
        for (const moved of everywhere(above(to))) for (const one of led) add(moved + last(to) + path.slice(old.length - 1), one)
    }
    own = found
  }
  return path => {
    const led = now(path)
    return { ...led, paths: own.size === 0 ? [led.path] : [...new Set([led.path, ...[...everywhere(path)].map(one => one || "/")])] }
  }
}
