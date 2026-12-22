/**
 * Which Node.js a project names, and whether a version is that one. No imports: a host's Worker, its
 * Container (`project-node-install.ts`) and `effect-ci run` on a laptop ask the same question.
 */
export interface NodeRequest {
  /** What names it: `.node-version`, `package.json (engines)`. */
  readonly source: string
  /** The version, range or alias, as written. */
  readonly version: string
}

/** Where a host keeps the Node.js a project names: `current` is the one its commands find first. No cache clears it. */
export const projectNodeHome = "/home/node/.effect-ci-node"
/** The exit status of an install whose project names a Node.js that can't be had. */
export const nodeUnavailableExit = 76

type Read = (path: string) => string | undefined

const json = (text: string | undefined): any => {
  try { return text === undefined ? undefined : JSON.parse(text) } catch { return undefined }
}
const line = (text: string | undefined) => text?.split("\n").map(line => line.replace(/#.*/, "").trim()).find(Boolean)
const text = (value: unknown) => typeof value === "string" && value.trim() ? value.trim() : undefined
const tools = (toml: string | undefined) => {
  const section = toml === undefined ? undefined : /^\s*\[tools\]\s*$([\s\S]*?)(?=^\s*\[|(?![\s\S]))/m.exec(toml)?.[1]
  return section === undefined ? undefined
    : /^\s*["']?(?:node|nodejs)["']?\s*=\s*(?:\[\s*)?(?:\{\s*version\s*=\s*)?["']([^"']+)["']/m.exec(section)?.[1]
}

/** Files that pin one version. */
const pins: ReadonlyArray<readonly [string, (read: Read, at: string) => string | undefined]> = [
  [".node-version", (read, at) => line(read(`${at}.node-version`))],
  [".nvmrc", (read, at) => line(read(`${at}.nvmrc`))],
  ["package.json (volta)", (read, at) => text(json(read(`${at}package.json`))?.volta?.node)],
  ["mise.toml", (read, at) => tools(read(`${at}mise.toml`))],
  [".mise.toml", (read, at) => tools(read(`${at}.mise.toml`))],
  [".tool-versions", (read, at) => /^\s*(?:node|nodejs)\s+(\S+)/m.exec(read(`${at}.tool-versions`) ?? "")?.[1]],
]
/** What a package says it runs on. */
const ranges: typeof pins = [
  ["package.json (devEngines)", (read, at) => {
    const runtime = json(read(`${at}package.json`))?.devEngines?.runtime
    return text([runtime].flat().find(entry => entry?.name === "node")?.version)
  }],
  ["package.json (engines)", (read, at) => text(json(read(`${at}package.json`))?.engines?.node)],
]
/** Every file `nodeRequest` may read in one folder. */
export const nodeFiles = [".node-version", ".nvmrc", "mise.toml", ".mise.toml", ".tool-versions", "package.json"] as const

/** The Node.js a project names. `folders` are its own and those above it in the repository, nearest first, each `""` or ending in `/`. */
export const nodeRequest = (read: Read, folders: ReadonlyArray<string>): NodeRequest | undefined => {
  for (const kind of [pins, ranges]) for (const at of folders) for (const [source, find] of kind) {
    const version = find(read, at)
    if (version !== undefined) return { source: `${at}${source}`, version }
  }
  return undefined
}

type Interval = readonly [from: number, to: number]
const number = (major: number, minor = 0, patch = 0) => (major * 1e5 + minor) * 1e5 + patch
const parse = (version: string) => {
  const match = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(version)
  return match ? number(+match[1]!, +match[2]!, +match[3]!) : undefined
}
const comparator = (part: string): Interval | undefined => {
  const match = /^(>=|<=|>|<|=|~>|~|\^)?v?(\d+|[xX*])(?:\.(\d+|[xX*]))?(?:\.(\d+|[xX*]))?$/.exec(part)
  if (!match) return undefined
  const [major, minor, patch] = match.slice(2).map(value => value === undefined || /[xX*]/.test(value) ? undefined : +value)
  const operator = match[1] ?? "="
  if (major === undefined) return operator === ">" || operator === "<" ? [0, 0] : [0, Infinity]
  const from = number(major, minor, patch)
  // The first version after all that a partial one (`22`, `22.1`) stands for.
  const after = minor === undefined ? number(major + 1) : patch === undefined ? number(major, minor + 1) : from + 1
  switch (operator) {
    case ">=": return [from, Infinity]
    case ">": return [after, Infinity]
    case "<": return [0, from]
    case "<=": return [0, after]
    case "^": return [from, major > 0 || minor === undefined ? number(major + 1) : minor > 0 || patch === undefined ? number(0, minor + 1) : from + 1]
    case "~": case "~>": return [from, minor === undefined ? number(major + 1) : number(major, minor + 1)]
    default: return [from, after]
  }
}
const intervals = (range: string): ReadonlyArray<Interval> | undefined => {
  const all = range.split("||").map((part): Interval | undefined => {
    const hyphen = /^\s*(\S+)\s+-\s+(\S+)\s*$/.exec(part)
    const parts = (hyphen ? `>=${hyphen[1]} <=${hyphen[2]}` : part).replace(/(>=|<=|>|<|=|~>|~|\^)\s+/g, "$1").split(/[\s,]+/).filter(Boolean).map(comparator)
    return parts.includes(undefined) ? undefined
      : parts.reduce<Interval>(([from, to], next) => [Math.max(from, next![0]), Math.min(to, next![1])], [0, Infinity])
  })
  return all.includes(undefined) ? undefined : all as ReadonlyArray<Interval>
}

/** One Node.js: its version, and its long-term support name if it has one. */
export interface NodeRelease { readonly version: string; readonly lts?: string | false | undefined }

/** Whether a release is what `version` names, or undefined when that names no version at all. `lts/*`, `lts/krypton`,
 * `latest` and nvm's `node` are names too: any release there already is `latest`. */
export const nodeSatisfies = (version: string, release: NodeRelease): boolean | undefined => {
  const lts = /^lts(?:[/-](.+))?$/i.exec(version)?.[1]
  if (/^lts([/-]|$)/i.test(version)) return lts === undefined || lts === "*" ? Boolean(release.lts) : release.lts ? release.lts.toLowerCase() === lts.toLowerCase() : false
  if (/^(latest|current|node|stable|system)$/i.test(version)) return true
  const wanted = intervals(version), is = parse(release.version)
  return wanted === undefined || is === undefined ? undefined : wanted.some(([from, to]) => is >= from && is < to)
}

/** The newest of `releases` that is what `version` names. */
export const newestNode = <Release extends NodeRelease>(version: string, releases: ReadonlyArray<Release>): Release | undefined =>
  releases.filter(release => nodeSatisfies(version, release)).sort((a, b) => (parse(b.version) ?? 0) - (parse(a.version) ?? 0))[0]
