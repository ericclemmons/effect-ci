import { linkFollower } from "@effect-ci/ci/trace"

/** `linkFollower` as a program in a Container has it. A bundler may name functions through `__name`. */
export const linkFollowerSource = `const __name = value => value; const linkFollower = ${String(linkFollower)}`

/**
 * What a trace doesn't say, as a program in a Container has it: the files Git tracks under `root` that were moved,
 * removed or hard-linked since `start` was written. The tracer names only a moved or linked file's new path, so what was
 * read there would otherwise be nobody's. A file whose status changed (`ctime`) counts, whatever changed it.
 */
export const movedFilesSource = String.raw`const movedFiles = (fs, path, git, root, start, written, made = new Set()) => {
  const at = fs.statSync(start).mtimeMs, look = name => { try { return fs.lstatSync(name, { throwIfNoEntry: false }) } catch (error) { if (error.code !== "ENOTDIR") throw error } }, files = new Set(), dirs = new Set(), folders = new Set()
  for (const name of git("ls-files", "-z")) {
    const file = path.join(root, name), now = look(file)
    for (let above = path.dirname(file); above.length > root.length && !folders.has(above); above = path.dirname(above)) folders.add(above)
    if (now && (now.isDirectory() || now.ctimeMs < at || written.has(file))) continue
    files.add(file)
    // Its folder may have been moved with it, and listed under its new name.
    if (!now) for (let above = path.dirname(file); above.length > root.length && !look(above) && !dirs.has(above); above = path.dirname(above)) dirs.add(above)
  }
  // A folder moved away and back: what is below it may have been read elsewhere. Those in made were only ever made (mkdir -p).
  for (const folder of written) if (folders.has(folder) && !made.has(folder) && look(folder)?.isDirectory()) dirs.add(folder + "/**")
  return { files: [...files], dirs: [...dirs] }
}`

/**
 * Runs in a check's Container once its trace is written, passed or not (a stop for an approval ends in a failure), and rewrites it: every path as the real file or folder it
 * led to, and each link on the way as a read of its own. `followed` says it did. Links are looked at after
 * the run, so one the run changed or removed leaves its reads unknown (`incomplete`).
 */
const program = String.raw`
import fs from "node:fs"; import path from "node:path"; import { createHash } from "node:crypto"; import { execFileSync } from "node:child_process"
${"${follower}"}
${"${moved}"}
const [file, root, installFile] = process.argv.slice(2), trace = JSON.parse(fs.readFileSync(file, "utf8"))
const git = (...args) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8", maxBuffer: 2 ** 30, stdio: ["ignore", "pipe", "ignore"] }).split("\0").filter(Boolean)
const lstat = at => { try { return fs.lstatSync(at, { throwIfNoEntry: false }) } catch (error) { if (error.code !== "ENOTDIR") throw error } }
const follow = linkFollower(fs)
const why = () => {
  for (const entry of git("ls-tree", "-r", "-z", "--full-tree", "HEAD")) if (entry.startsWith("120000 ")) {
    const tab = entry.indexOf("\t"), hash = entry.slice(0, tab).split(" ")[2], name = entry.slice(tab + 1)
    const target = lstat(path.join(root, name))?.isSymbolicLink() ? fs.readlinkSync(path.join(root, name), "buffer") : undefined
    if (!target || createHash(hash.length === 40 ? "sha1" : "sha256").update("blob " + target.length + "\0").update(target).digest("hex") !== hash) return "the link '" + name + "' isn't as the commit has it"
  }
  const { links = {} } = JSON.parse(fs.existsSync(installFile) && fs.readFileSync(installFile, "utf8") || "{}")
  for (const [name, to] of Object.entries(links)) {
    let now
    try { now = path.relative(root, fs.realpathSync(path.join(root, name))) } catch {}
    if (now !== to) return "it changed the link '" + name + "'"
  }
  // The kernel follows these for the process itself: nothing says where they led.
  const own = [...trace.reads, ...trace.readDirs].find(name => /^\/proc\/[^/]+\/(task\/[^/]+\/)?(cwd|root|fd\/\d+)\/./.test(name))
  if (own) return "it read '" + own + "', and where that led isn't known"
  const written = new Set(trace.writes.map(name => path.resolve(name))), gone = new Map()
  // Made as a folder, and never as anything else: what was read below it was there, whatever became of it.
  const folders = new Set(trace.folders), made = new Set(trace.folders?.map(name => follow(path.resolve(name)).path))
  for (const name of trace.writes) if (!folders.has(name)) made.delete(follow(path.resolve(name)).path)
  // No install says what made a file Git doesn't track, so one that moved may have been read elsewhere.
  const before = fs.readFileSync(file + ".before", "utf8").split("\n"), start = fs.statSync(file + ".before").mtimeMs
  if (before[0] === "null") for (const line of before.slice(1)) if (line && !line.startsWith("//") && line !== ".effect-ci/") {
    const name = path.join(root, line.startsWith('"') ? JSON.parse(line) : line), now = lstat(name)
    if (!now || now.ctimeMs >= start && !written.has(name)) return "it moved, removed or changed '" + line + "', which no commit has"
  }
  for (const read of [...trace.reads, ...trace.readDirs]) {
    const name = path.resolve(read)
    if (written.has(name)) continue
    for (let at = path.dirname(name); at.length > root.length && at.startsWith(root + "/"); at = path.dirname(at)) if (written.has(at)) {
      if (!gone.has(at)) gone.set(at, !lstat(at) && !made.has(at))
      if (gone.get(at)) return "it read '" + path.relative(root, name) + "' below what it made and removed: a link, or a folder"
    }
  }
}
if (!trace.incomplete) try {
  const reason = why()
  if (reason) trace.incomplete = reason
  else {
    const real = fs.realpathSync(root), links = new Set()
    const named = name => name === real ? root : name.startsWith(real + "/") ? root + name.slice(real.length) : name
    const all = list => [...new Set(list.map(name => {
      if (/^\/(proc|sys|dev)(\/|$)/.test(name) || !name.startsWith("/")) return name
      const led = follow(name)
      for (const link of led.through) links.add(named(link))
      return named(led.path)
    }))]
    const writes = all(trace.writes), moved = movedFiles(fs, path, git, root, file + ".before", new Set(writes), new Set(trace.folders))
    const reads = [...all(trace.reads), ...moved.files], readDirs = [...all(trace.readDirs), ...moved.dirs]
    Object.assign(trace, { reads: [...new Set([...reads, ...links])], readDirs, writes, followed: true })
  }
} catch (error) { trace.incomplete = "where its links lead isn't known: " + String(error.message).split("\n")[0].slice(0, 200) }
fs.writeFileSync(file, JSON.stringify(trace))`.replace("${follower}", () => linkFollowerSource).replace("${moved}", () => movedFilesSource)

const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`
/** Follows the links in `trace`, whatever the check's own result was. */
export const followTrace = (trace: string, root: string, install: string): string =>
  `[ ! -f ${quote(trace)} ] || node --input-type=module - ${quote(trace)} ${quote(root)} ${quote(install)} >&2 <<'FOLLOW_LINKS_END'\n${program}\nFOLLOW_LINKS_END\n`
