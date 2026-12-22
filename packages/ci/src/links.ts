import type { lstatSync, readlinkSync } from "node:fs"

/**
 * Where a path leads, as the operating system follows it: the real path, and what it goes through to get
 * there (each link, and each folder a `..` leaves). A trace names a path as the program wrote it, while a
 * commit changes real files and links, so nothing compares a traced path before this.
 *
 * Hosts run it in a check's Container as its own source text (@effect-ci/cloudflare `trace-links.ts`):
 * it uses nothing but its arguments.
 */
export function linkFollower(fs: { readonly lstatSync: typeof lstatSync; readonly readlinkSync: typeof readlinkSync }): (path: string) => { readonly path: string; readonly through: ReadonlyArray<string> } {
  const known = new Map<string, string | undefined>()
  const linked = (path: string) => {
    // Below a file there is nothing: programs look for a tsconfig.json there.
    try { return fs.lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() } catch (error) { if ((error as { code?: unknown }).code !== "ENOTDIR") throw error }
  }
  const target = (path: string): string | undefined => {
    if (!known.has(path)) known.set(path, linked(path) ? fs.readlinkSync(path, "utf8") : undefined)
    return known.get(path)
  }
  return path => {
    const through: Array<string> = [], rest = path.split("/").reverse()
    let at = "", links = 0
    while (rest.length > 0) {
      const name = rest.pop()!
      if (name === "" || name === ".") continue
      if (name === "..") {
        if (at) through.push(at)
        at = at.slice(0, Math.max(0, at.lastIndexOf("/")))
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
    return { path: at || "/", through }
  }
}
