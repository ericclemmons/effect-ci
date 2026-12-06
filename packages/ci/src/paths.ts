import * as Glob from "effect/Glob"

/** `\` may escape only glob syntax, so a Windows path such as `apps\site\**` is an error. */
const badEscape = (pattern: string) => pattern.replace(/\\[\\*?[\]{}]/g, "").includes("\\")

/** Repository-relative Effect globs, including dotfiles. A leading `!` excludes. */
export function pathPatterns(patterns: string | ReadonlyArray<string>): ReadonlyArray<string> {
  const values = typeof patterns === "string" ? [patterns] : [...patterns]

  if (!values.length || values.length > 64) throw Error("Provide between 1 and 64 path globs")
  for (const value of values) {
    const pattern = value.startsWith("!") ? value.slice(1) : value
    if (!pattern || pattern.startsWith("/") ||
        pattern.split("/").some(part => part === ".." || part === ".") || /[\x00-\x1f]/.test(pattern) || badEscape(pattern))
      throw Error("Expected a relative Effect glob")
  }

  return [...new Set(values)].sort()
}

/** True when a segment has `*`, `?` or `[` that `\` does not escape. */
const hasWildcard = (segment: string) => /(?:^|[^\\])(?:\\\\)*[*?[]/.test(segment)

/** Every directory above a repository path: `a/b/c` → `a`, `a/b`. */
const parents = (path: string) => path.split("/").slice(0, -1).map((_, i, parts) => parts.slice(0, i + 1).join("/"))

/** A pattern covers a path it matches, or every path under a directory it names:
 * a pattern ending in `/` names directories, and so does one whose last segment
 * has no wildcard (`apps/site`), because Git reports files, never directories.
 */
const covering = (pattern: string) => {
  const directoryOnly = pattern.endsWith("/")
  const glob = Glob.make(directoryOnly ? pattern.slice(0, -1) : pattern, { dot: true })
  const namesDirectories = directoryOnly || !hasWildcard(pattern.slice(pattern.lastIndexOf("/") + 1))
  return (path: string) => (!directoryOnly && Glob.match(glob, path)) ||
    (namesDirectories && parents(path).some(parent => Glob.match(glob, parent)))
}

/** Whether one repository path counts: covered by a positive pattern (or there is none) and by no `!` pattern.
 * Source comparisons and deployments share this meaning. */
export function pathFilter(patterns: ReadonlyArray<string>): (path: string) => boolean {
  const positives = patterns.filter(p => !p.startsWith("!")).map(covering)
  const exclusions = patterns.filter(p => p.startsWith("!")).map(p => covering(p.slice(1)))
  return path => (!positives.length || positives.some(covers => covers(path))) && !exclusions.some(covers => covers(path))
}

/** Whether any path counts. */
export function pathsMatch(patterns: ReadonlyArray<string>): (paths: ReadonlyArray<string>) => boolean {
  const counts = pathFilter(patterns)
  return paths => paths.some(counts)
}

/** Literal traversal roots of the positive patterns (`""`, the whole tree, when there are none). */
export function pathPrefixes(patterns: ReadonlyArray<string>): ReadonlyArray<string> {
  const positives = patterns.filter(p => !p.startsWith("!"))
  if (!positives.length) return [""]
  return [...new Set(positives.map(pattern => {
    const parts = pattern.replace(/\/$/, "").split("/"), first = parts.findIndex(part => /[?*{\[\\]/.test(part))

    return (first < 0 ? parts : parts.slice(0, first)).join("/")
  }))]
}
