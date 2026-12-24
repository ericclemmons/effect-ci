import { answeredByHost, gitPhrases, gitQuestions, harmlessSettings, harmlessVariables, namesCommit, nothingMore } from "@effect-ci/ci/supersede"
import * as CIInternal from "@effect-ci/ci/internal"
import { linkFollower } from "@effect-ci/ci/trace"
import { dockerRan } from "./docker-ran.ts"

/** `linkFollower` as a program in a Container has it. A bundler may name functions through `__name`. */
export const linkFollowerSource = `const __name = value => value; const linkFollower = ${String(linkFollower)}
// Everything in a folder that was moved may have been read or listed where it went.
const movedFolders = (trace, follow) => (trace.moves ?? []).flatMap(([from]) => follow(from).paths.map(path => path + "/**"))`

/**
 * Runs in a check's Container once its trace is written, passed or not (a stop for an approval ends in a failure), and rewrites it: every path as the real file or folder it
 * led to, and each link on the way as a read of its own. `followed` says it did. Links are looked at after
 * the run, and where the check's own links led is in its trace: a read below one is a read everywhere it may have led.
 * What stays unknown leaves the trace `incomplete`.
 */
const program = String.raw`
import fs from "node:fs"; import http from "node:http"; import path from "node:path"; import { createHash } from "node:crypto"; import { execFile, execFileSync } from "node:child_process"; import { promisify } from "node:util"; import { pathToFileURL } from "node:url"
${"${follower}"}
// What it spends its time on, for "ci profile" (as branch-supersede.ts writes it): each since the one before.
let since = Math.round(performance.timeOrigin)
const mark = name => { const now = Date.now(); if (process.env.${CIInternal.callsName}) try { fs.appendFileSync(process.env.${CIInternal.callsName}, JSON.stringify([name, since, now]) + "\n") } catch {} since = now }
mark("node: start")
const [file, root, installFile, commit, next] = process.argv.slice(2), trace = JSON.parse(fs.readFileSync(file, "utf8"))
mark("node: read the trace")
// Each asked once, and together: one after the other they are half of this program's time.
const ask = (program, args) => { const said = promisify(execFile)(program, args, { cwd: root, encoding: "utf8", maxBuffer: 2 ** 30 }).then(({ stdout }) => stdout); said.catch(() => {}); return said }
const list = async said => (await said).split("\0").filter(Boolean)
const inCommit = ask("git", ["ls-tree", "-r", "-z", "--full-tree", commit]), noLonger = ask("git", ["diff-index", "--name-only", "--diff-filter=D", "-z", commit])
const settings = ask("/usr/bin/git", ["config", "--list", "--name-only"])
const docker = process.platform === "linux" && dockerRan(fs, http, process.env, file + ".before")
const lstat = at => { try { return fs.lstatSync(at, { throwIfNoEntry: false }) } catch (error) { if (error.code !== "ENOTDIR") throw error } }
let follow, removed
// The commit's folders.
const folders = new Set()
const why = async () => {
  // The commit's files that are gone: this check, or its install, found them there. The trace names a removed one only if something read it.
  removed = await list(noLonger)
  // An older tracer doesn't say what was moved, so it may have been read elsewhere.
  if (removed.length && !trace.links) return "it removed '" + removed[0] + "', which Git tracks"
  const known = []
  for (const entry of await list(inCommit)) {
    const tab = entry.indexOf("\t"), hash = entry.slice(0, tab).split(" ")[2], name = entry.slice(tab + 1)
    for (let at = path.dirname(name); at !== "." && !folders.has(at); at = path.dirname(at)) folders.add(at)
    if (!entry.startsWith("120000 ")) continue
    const target = lstat(path.join(root, name))?.isSymbolicLink() ? fs.readlinkSync(path.join(root, name), "buffer") : undefined
    if (!target || createHash(hash.length === 40 ? "sha1" : "sha256").update("blob " + target.length + "\0").update(target).digest("hex") !== hash) return "the link '" + name + "' isn't as the commit has it"
    known.push([path.join(root, name), target.toString()])
  }
  const { links = {} } = JSON.parse(fs.existsSync(installFile) && fs.readFileSync(installFile, "utf8") || "{}")
  for (const [name, to] of Object.entries(links)) {
    let now
    try { now = path.relative(root, fs.realpathSync(path.join(root, name))) } catch {}
    if (now !== to) return "it changed the link '" + name + "'"
    known.push([path.join(root, name), path.join(root, to)])
  }
  follow = linkFollower(fs, trace, known)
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
const answersOf = async () => {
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
  // One it looked for elsewhere, as a check with a HOME of its own does, says nothing when there is none.
  if (trace.reads.some(name => isSettings.test(name) && !usual.includes(name) && lstat(name)) || wrote.some(name => isSettings.test(name) || name === "/etc/gitconfig")) return putBack(byGit)
  try { if (/^include/im.test(await settings)) return putBack(byGit) } catch { return putBack(byGit) }
  // No tracked file differs from the commit's, nor did this command write one and put it back.
  let clean
  const said = (...args) => execFileSync(git, args, { cwd: root, encoding: "utf8", maxBuffer: 1e9, stdio: ["ignore", "pipe", "ignore"] })
  const unchanged = () => { try { return clean ??= said("diff", "HEAD", "--no-ext-diff", "--name-only") === "" && !said("ls-files", "-z").split("\0").some(name => name && wroteHere.has(name)) } catch { return clean = false } }
  const wroteHere = new Set(wrote.flatMap(name => own.filter(at => name.startsWith(at)).map(at => name.slice(at.length))))
  // What it asked: one of the questions, or a phrase that asks one or more of them.
  const plain = args => args[0] === "-c" && harmlessSettings.includes(args[1]) ? plain(args.slice(2)) : args
  const answers = {}, asks = ({ asked: [program, ...given], variables }, args = plain(given)) => program !== git || variables.some(name => !harmlessVariables.includes(name)) ? undefined
    : phrases.find(phrase => JSON.stringify(phrase.arguments) === JSON.stringify(args) && (!phrase.empty || unchanged()))?.asks
  // With the commit's name, anything else that reads Git's history finds its message, its author and what came before it.
  const history = byGit.some(read => !asks(read)) || [...trace.reads, ...trace.readDirs].some(name => follow(path.resolve(name)).paths.some(at => /^\.git\/objects(\/|$)/.test(data(at) ?? "")))
  if (!history) answers[${JSON.stringify(nothingMore)}] = ""
  putBack(byGit.filter(read => {
    const asked = asks(read), { path: name } = read
    if (!asked || asked.includes("its commit") && history) return true
    try { for (const question of asked) answers[question] ??= answeredByHost.includes(question) ? "" : execFileSync(git, questions[question], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trimEnd() } catch { return true }
    const at = data(path.resolve(name))
    return !at || !(at === ".git/HEAD" || namesCommit(at))
  }))
  if (Object.keys(answers).length) trace.answers = answers
}
if (trace.incomplete) putBack(byGit)
else try {
  const reason = await why()
  mark("node: the commit's files and links")
  if (reason) trace.incomplete = reason
  else {
    await answersOf()
    if (await docker) trace.docker = true
    mark("node: what Docker ran")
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
    Object.assign(trace, { reads: [...new Set([...reads, ...links, ...removed.map(name => path.join(root, name))])], readDirs: [...new Set([...readDirs, ...[...emptied].map(name => path.join(root, name))])], writes, followed: true })
  }
} catch (error) { trace.incomplete = "where its links lead isn't known: " + String(error.message).split("\n")[0].slice(0, 200) }
mark("node: where its paths lead, and what it asked Git")
fs.writeFileSync(file, JSON.stringify(trace))
if (next && fs.existsSync(next)) await import(pathToFileURL(next))
mark("node: its record")`.replace("${follower}", () => `${linkFollowerSource}
const questions = ${JSON.stringify(gitQuestions)}, phrases = [...Object.keys(questions).map(question => ({ asks: [question], arguments: questions[question] })), ...${JSON.stringify(gitPhrases)}], answeredByHost = ${JSON.stringify(answeredByHost)}, harmlessSettings = ${JSON.stringify(harmlessSettings)}, harmlessVariables = ${JSON.stringify(harmlessVariables)}, namesCommit = ${String(namesCommit)}, dockerRan = ${String(dockerRan)}`)

const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`
/** Follows the links in `trace`, whatever the check's own result was. `commit` and `next` are shell words: what was checked out when
 * it started, and a program that reads the rewritten trace (check-reads-main.js), run in the same process: Node starts once. */
export const followTrace = (trace: string, root: string, install: string, commit: string, next: string): string =>
  `[ ! -f ${quote(trace)} ] || node --input-type=module - ${quote(trace)} ${quote(root)} ${quote(install)} ${commit} ${next} >&2 <<'FOLLOW_LINKS_END'\n${program}\nFOLLOW_LINKS_END\n`
