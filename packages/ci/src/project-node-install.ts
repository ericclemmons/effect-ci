/**
 * Puts the Node.js a project names first in a host's Container. Its own file: the host's install runs
 * it with Node alone, before anything of the project is there.
 */
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { delimiter, dirname, join, relative, resolve, sep } from "node:path"
import { newestNode, type NodeRelease, nodeRequest, nodeSatisfies } from "./project-node.ts"

/** `folder` and those above it up to `root`, as `nodeRequest` wants them, and what reads a file there. */
export const nodeFolders = (root: string, folder: string) => {
  const parts = relative(root, resolve(root, folder)).split(sep).filter(Boolean)
  return {
    folders: [...parts.map((_, index) => `${parts.slice(0, parts.length - index).join("/")}/`), ""],
    read: (path: string) => { try { return readFileSync(join(root, path), "utf8") } catch { return undefined } },
  }
}

/** What stops an install: the project names a Node.js that can't be had. */
export class NodeUnavailable extends Error {}

const get = async (url: string): Promise<Buffer> => {
  for (let tries = 1; ; tries++) {
    let why: string
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(120_000) })
      if (response.ok) return Buffer.from(await response.arrayBuffer())
      why = `HTTP ${response.status}`
    } catch (error) { why = (error as Error).message }
    if (tries === 3) throw new NodeUnavailable(`${url} can't be downloaded (${why})`)
    await new Promise(done => setTimeout(done, tries * 1000))
  }
}

/** Installs the Node.js that the project in `root`'s `folder` names under `home`, unless the one running this, or one
 * already there, is what it names: those answer without the network. `home/current` is the one to use, or absent for
 * this one. Returns one line that says which, and why. */
export const installProjectNode = async (options: {
  readonly root: string
  readonly folder: string
  readonly home: string
  readonly dist?: string
  readonly own?: NodeRelease
}): Promise<{ readonly version: string; readonly line: string }> => {
  const { home, dist = "https://nodejs.org/dist", own = { version: process.versions.node, lts: process.release.lts } } = options
  const current = join(home, "current"), { read, folders } = nodeFolders(options.root, options.folder)
  const use = (version: string, line: string) => {
    rmSync(current, { force: true })
    if (version !== own.version) {
      mkdirSync(home, { recursive: true })
      symlinkSync(version, current)
    }
    return { version, line: `node: ${version}, ${line}` }
  }
  const request = nodeRequest(read, folders)
  if (!request) return use(own.version, "the host's: the project names none")
  const { source, version } = request, asks = `${source} asks for Node.js ${version}`
  const fits = nodeSatisfies(version, own)
  if (fits === undefined) throw new NodeUnavailable(`${asks}, which is no version`)
  if (fits) return use(own.version, `the host's: ${asks}`)
  const there = (existsSync(home) ? readdirSync(home) : []).filter(name => /^\d+\.\d+\.\d+$/.test(name)).map((name): NodeRelease => ({
    version: name, lts: /^lts/i.test(version) && execFileSync(join(home, name, "bin", "node"), ["-p", "process.release.lts || ''"], { encoding: "utf8" }).trim() }))
  const kept = newestNode(version, there)
  if (kept) return use(kept.version, `already here: ${asks}`)
  const releases = JSON.parse((await get(`${dist}/index.json`)).toString("utf8")) as ReadonlyArray<NodeRelease>
  const release = newestNode(version, releases)?.version.replace(/^v/, "")
  if (!release) throw new NodeUnavailable(`${asks}, and nodejs.org has no such version`)
  const file = `node-v${release}-${process.platform}-${process.arch}.tar.gz`
  const [archive, sums] = await Promise.all([get(`${dist}/v${release}/${file}`), get(`${dist}/v${release}/SHASUMS256.txt`)])
  if (!sums.toString("utf8").split("\n").includes(`${createHash("sha256").update(archive).digest("hex")}  ${file}`)) {
    throw new NodeUnavailable(`${file} isn't the file nodejs.org lists (its hash differs)`)
  }
  mkdirSync(home, { recursive: true })
  const unpacked = mkdtempSync(join(home, "unpacking-"))
  try {
    // Its headers and manuals aren't used: node-gyp downloads its own.
    execFileSync("tar", ["-xz", "--strip-components=1", "--exclude=*/include", "--exclude=*/share", "-C", unpacked], { input: archive, stdio: ["pipe", "ignore", "inherit"] })
    keepPnpm(unpacked, release)
    renameSync(unpacked, join(home, release))
  } finally { rmSync(unpacked, { recursive: true, force: true }) }
  return use(release, `installed: ${asks}`)
}

/** The host's pnpm needs Node.js 22. On an older one it starts on the host's, and what it runs still finds the project's. */
const keepPnpm = (node: string, version: string) => {
  if (Number(version.split(".")[0]) >= 22) return
  const found = (process.env.PATH ?? "").split(delimiter).map(folder => join(folder, "pnpm")).find(path => existsSync(path))
  if (!found) return
  const path = join(node, "bin", "pnpm")
  if (dirname(found) !== dirname(path)) writeFileSync(path, `#!/bin/sh\nexec '${process.execPath}' '${realpathSync(found)}' "$@"\n`, { mode: 0o755 })
}
