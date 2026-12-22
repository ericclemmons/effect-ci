import { gitQuestions, namesCommit } from "@effect-ci/ci/supersede"
import { linkFollower } from "@effect-ci/ci/trace"

/** `linkFollower` as a program in a Container has it. A bundler may name functions through `__name`. */
export const linkFollowerSource = `const __name = value => value; const linkFollower = ${String(linkFollower)}
// Everything in a folder that was moved may have been read or listed where it went.
const movedFolders = (trace, follow) => (trace.moves ?? []).flatMap(([from]) => follow(from).paths.map(path => path + "/**"))`

/**
 * Runs in a check's Container once its trace is written, passed or not (a stop for an approval ends in a failure), and rewrites it: every path as the real file or folder it
 * led to, and each link on the way as a read of its own. `followed` says it did. Links are looked at after
 * the run, and where the check's own links led is in its trace: a read below one is a read everywhere it may have led.
 * What stays unknown leaves the trace `incomplete`. Then it leaves out what no host lists (`neverListed`).
 */
const program = String.raw`
import fs from "node:fs"; import path from "node:path"; import { createHash } from "node:crypto"; import { execFileSync } from "node:child_process"
${"${follower}"}
const [file, root, installFile, commit] = process.argv.slice(2), trace = JSON.parse(fs.readFileSync(file, "utf8"))
const git = (...args) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8", maxBuffer: 2 ** 30, stdio: ["ignore", "pipe", "ignore"] }).split("\0").filter(Boolean)
const lstat = at => { try { return fs.lstatSync(at, { throwIfNoEntry: false }) } catch (error) { if (error.code !== "ENOTDIR") throw error } }
let follow, removed
// The commit's folders.
const folders = new Set()
const why = () => {
  // The commit's files that are gone: this check, or its install, found them there. The trace names a removed one only if something read it.
  removed = git("diff-index", "--name-only", "--diff-filter=D", "-z", commit)
  // An older tracer doesn't say what was moved, so it may have been read elsewhere.
  if (removed.length && !trace.links) return "it removed '" + removed[0] + "', which Git tracks"
  const known = []
  for (const entry of git("ls-tree", "-r", "-z", "--full-tree", commit)) {
    const tab = entry.indexOf("\t"), hash = entry.slice(0, tab).split(" ")[2], name = entry.slice(tab + 1)
    for (let at = path.dirname(name); at !== "." && !folders.has(at); at = path.dirname(at)) folders.add(at)
    if (!entry.startsWith("120000 ")) continue
    const target = lstat(path.join(root, name))?.isSymbolicLink() ? fs.readlinkSync(path.join(root, name), "buffer") : undefined
    if (!target || createHash(hash.length === 40 ? "sha1" : "sha256").update("blob " + target.length + "\0").update(target).digest("hex") !== hash) return "the link '" + name + "' isn't as the commit has it"
    known.push([path.join(root, name), target.toString()])
  }
  const { links = {} } = JSON.parse(fs.existsSync(installFile) && fs.readFileSync(installFile, "utf8") || "{}")
  const now = linkFollower(fs)
  for (const [name, to] of Object.entries(links)) {
    if (!lstat(path.join(root, name))?.isSymbolicLink() || path.relative(root, now(path.join(root, name)).path) !== to) return "it changed the link '" + name + "'"
    known.push([path.join(root, name), path.join(root, to)])
  }
  // What the same check made here before it stopped to ask for an approval was there for it too.
  const earlier = fs.readdirSync(path.dirname(file)).filter(name => /^supersede-.*\.json$/.test(name) && name !== path.basename(file)).map(name => JSON.parse(fs.readFileSync(path.join(path.dirname(file), name), "utf8")))
  const all = field => [...earlier, trace].flatMap(trace => trace[field] ?? [])
  follow = linkFollower(fs, { links: all("links"), moves: all("moves") }, known)
  const written = new Set(trace.writes.map(name => path.resolve(name))), gone = new Map(), below = (read, at) => "it read '" + (read.startsWith(root + "/") ? path.relative(root, read) : read) + "' below " + at
  if (trace.links) {
    // What was below these isn't named by the move: everything in the checkout, or a process's own folder.
    const odd = trace.moves.map(([from]) => path.resolve(from)).find(from => (root + "/").startsWith(from + "/") || (fs.realpathSync(root) + "/").startsWith(from + "/") || /^\/(proc|dev)\//.test(from))
    if (odd) return "it moved '" + odd + "'"
    // What it read of Git's data there names the commit, under a name that doesn't say so.
    if (trace.moves.some(([from]) => follow(path.resolve(from)).paths.some(at => (at + "/").startsWith(path.join(root, ".git") + "/") || (at + "/").startsWith(path.join(fs.realpathSync(root), ".git") + "/")))) return "it moved Git's data"
    return
  }
  // An older tracer: nothing says what a path that is gone was.
  // Made as a folder, and never as anything else: what was read below it was there, whatever became of it.
  const madeFolders = new Set(trace.folders), made = new Set(trace.folders?.map(name => follow(path.resolve(name)).path))
  for (const name of trace.writes) if (!madeFolders.has(name)) made.delete(follow(path.resolve(name)).path)
  for (const read of [...trace.reads, ...trace.readDirs]) {
    const name = path.resolve(read)
    if (written.has(name)) continue
    for (let at = path.dirname(name); at !== path.dirname(at); at = path.dirname(at)) if (written.has(at)) {
      if (!gone.has(at)) gone.set(at, !lstat(at) && !made.has(at))
      if (gone.get(at)) return below(name, "what it made and removed: a link, or a folder")
    }
  }
}
// What Git read to answer one of gitQuestions doesn't count, its answer does. Everything else it read does.
const byGit = trace.git ?? []
delete trace.git
const putBack = reads => { for (const { path, listed } of reads) trace[listed ? "readDirs" : "reads"].push(path) }
const answersOf = () => {
  const own = [root, fs.realpathSync(root)].map(at => at + "/")
  const data = name => { const at = own.find(at => name.startsWith(at + ".git/")); return at && name.slice(at.length) }
  const git = "/usr/bin/git", { scripts = [] } = JSON.parse(fs.existsSync(installFile) && fs.readFileSync(installFile, "utf8") || "{}")
  // Its answer now is the one it gave, unless Git's data or Git itself was written. Objects never change what they say.
  const wrote = trace.writes.map(name => follow(path.resolve(name)).path)
  const other = [...wrote.filter(name => !trace.folders?.includes(name)), ...scripts.flatMap(({ writes }) => writes)].some(name => name === git || git.startsWith(name + "/"))
  const earlier = fs.readdirSync(path.dirname(file)).some(name => /^supersede-.*\.json$/.test(name) && name !== path.basename(file))
  if (earlier || other || wrote.some(name => /^\.git\/(?!objects\/)/.test(data(name) ?? ""))) return putBack(byGit)
  // Settings can include any file, Git's own HEAD too. So it read the usual ones, as they are now, and they include nothing.
  const { HOME, XDG_CONFIG_HOME } = process.env, isSettings = /\/(\.gitconfig|git\/config)$/
  const usual = [HOME + "/.gitconfig", (XDG_CONFIG_HOME || HOME + "/.config") + "/git/config"]
  if (trace.reads.some(name => isSettings.test(name) && !usual.includes(name)) || wrote.some(name => isSettings.test(name) || name === "/etc/gitconfig")) return putBack(byGit)
  try { if (/^include/im.test(execFileSync(git, ["config", "--list", "--name-only"], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }))) return putBack(byGit) } catch { return putBack(byGit) }
  const answers = {}
  putBack(byGit.filter(({ asked: [program, ...args], variables, path: name }) => {
    const question = Object.keys(questions).find(question => JSON.stringify(questions[question]) === JSON.stringify(args))
    if (!question || program !== git || variables.length) return true
    try { answers[question] ??= execFileSync(git, args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trimEnd() } catch { return true }
    const read = data(path.resolve(name))
    return !read || !(read === ".git/HEAD" || namesCommit(read))
  }))
  if (Object.keys(answers).length) trace.answers = answers
}
if (trace.incomplete) putBack(byGit)
else try {
  const reason = why()
  if (reason) trace.incomplete = reason
  else {
    answersOf()
    const real = fs.realpathSync(root), links = new Set()
    const named = name => name === real ? root : name.startsWith(real + "/") ? root + name.slice(real.length) : name
    const all = (list, paths) => [...new Set(list.flatMap(name => {
      if (/^\/(proc|sys|dev)(\/|$)/.test(name) || !name.startsWith("/")) return [name]
      const led = follow(name)
      for (const link of led.through) links.add(named(link))
      return paths ? led.paths.map(named) : [named(led.path)]
    }))]
    const reads = all(trace.reads, true), readDirs = [...all(trace.readDirs, true), ...movedFolders(trace, follow).map(named)], writes = all(trace.writes)
    // Removing a folder, making it again or moving another over it only works on an empty one: what else is in it counts.
    const emptied = new Set(writes.map(name => path.relative(root, name)).filter(name => folders.has(name)))
    for (const name of removed) for (let at = path.dirname(name); at !== "."; at = path.dirname(at)) {
      emptied.add(at)
      if (lstat(path.join(root, at))?.isDirectory()) break
    }
    // Real paths, so a workspace package linked into node_modules is the package. What the install read stands for the rest there,
    // the lockfile, the tools' versions and the image for what is outside the checkout. Git's data may be elsewhere.
    const install = fs.existsSync(installFile) && fs.statSync(installFile).size > 0, cache = root + "/.effect-ci"
    const packages = name => name.startsWith(root + "/") && name.slice(root.length).split("/").includes("node_modules")
    const listed = name => name === root || !name.startsWith("/") || (name.startsWith(root + "/") ? !install || !(packages(name) || name === cache || name.startsWith(cache + "/")) : /\/\.git(\/|$)/.test(name))
    const at = name => path.join(root, name), read = [...new Set([...reads, ...links, ...removed.map(at)])], dirs = [...new Set([...readDirs, ...[...emptied].map(at)])]
    Object.assign(trace, { reads: read.filter(listed), readDirs: dirs.filter(listed), writes: writes.filter(listed), followed: true, installed: [...read, ...dirs].some(packages) })
  }
} catch (error) { trace.incomplete = "where its links lead isn't known: " + String(error.message).split("\n")[0].slice(0, 200) }
fs.writeFileSync(file, JSON.stringify(trace))`.replace("${follower}", () => `${linkFollowerSource}
const questions = ${JSON.stringify(gitQuestions)}, namesCommit = ${String(namesCommit)}`)

const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`
/** Follows the links in `trace`, whatever the check's own result was. `commit` is a shell word: what was checked out when it started. */
export const followTrace = (trace: string, root: string, install: string, commit: string): string =>
  `[ ! -f ${quote(trace)} ] || node --input-type=module - ${quote(trace)} ${quote(root)} ${quote(install)} ${commit} >&2 <<'FOLLOW_LINKS_END'\n${program}\nFOLLOW_LINKS_END\n`
