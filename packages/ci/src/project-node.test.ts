import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { execFileSync } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readlinkSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import test from "node:test"
import { newestNode, nodeRequest, nodeSatisfies } from "./project-node.ts"
import { installProjectNode, NodeUnavailable } from "./project-node-install.ts"

const request = (files: Record<string, string>, folders = [""]) => nodeRequest(path => files[path], folders)

test("a pinned version comes before what a package says it runs on, and the nearest folder first", () => {
  const engines = JSON.stringify({ engines: { node: ">=20" } })
  assert.equal(request({}), undefined)
  assert.equal(request({ "package.json": "{ not json" }), undefined)
  assert.deepEqual(request({ ".node-version": "v26.13.0\n", ".nvmrc": "24", "package.json": engines }), { source: ".node-version", version: "v26.13.0" })
  assert.deepEqual(request({ ".nvmrc": "# ours\nlts/krypton # yes\n", "package.json": engines }), { source: ".nvmrc", version: "lts/krypton" })
  assert.deepEqual(request({ "package.json": JSON.stringify({ volta: { node: "22.1.0" }, engines: { node: "20" } }) }), { source: "package.json (volta)", version: "22.1.0" })
  assert.deepEqual(request({ "package.json": JSON.stringify({ devEngines: { runtime: [{ name: "bun" }, { name: "node", version: "^24.4.0" }] }, engines: { node: "20" } }) }),
    { source: "package.json (devEngines)", version: "^24.4.0" })
  assert.deepEqual(request({ ".tool-versions": "pnpm 10\nnodejs 20.11.1\n" }), { source: ".tool-versions", version: "20.11.1" })
  for (const node of ['node = "26"', 'nodejs = ["26", "24"]', 'node = { version = "26" }', '"node" = \'26\'']) {
    assert.equal(request({ "mise.toml": `[env]\nnode = "1"\n[tools]\npnpm = "10"\n${node}\n[tasks.x]\nnode = "2"\n` })?.version, "26", node)
  }
  assert.equal(request({ "mise.toml": '[env]\nnode = "1"\n' }), undefined)
  const nested = { ".node-version": "26", "apps/web/package.json": engines, "package.json": engines }
  assert.equal(request(nested, ["apps/web/", ""])?.source, ".node-version")
  assert.equal(request({ ...nested, "apps/web/.nvmrc": "22" }, ["apps/web/", ""])?.source, "apps/web/.nvmrc")
})

test("a release is what a version, range or alias names", () => {
  const krypton = { version: "24.20.0", lts: "Krypton" }, current = { version: "v27.1.0", lts: false } as const
  for (const version of ["24", "v24", "24.x", "24.20", "24.20.0", ">=18", "^24.13.0", "~24.20", "^22 || ^24", ">=20 <25", ">= 20, < 25", "22 - 24", "*", "", "lts/*", "lts", "lts/krypton", "lts/Krypton", "lts-krypton", "node", "latest"]) {
    assert.equal(nodeSatisfies(version, krypton), true, version)
  }
  for (const version of ["26", "24.19", "24.20.1", ">24", "^24.21", "~24.19", "<24", "20 - 22", "lts/lithium"]) assert.equal(nodeSatisfies(version, krypton), false, version)
  for (const version of ["lts/*", "lts/krypton"]) assert.equal(nodeSatisfies(version, current), false, version)
  for (const version of ["iron", "ref:v24", "26.13.0-nightly", "../24"]) assert.equal(nodeSatisfies(version, krypton), undefined, version)
  assert.equal(newestNode(">=24", [{ version: "v28.0.0-alpha.1" }, krypton, current])?.version, "v27.1.0")
  assert.equal(newestNode("latest", [{ version: "v28.0.0-alpha.1" }, krypton, current])?.version, "v27.1.0")
})

test("a host installs the Node.js a project names once, and never uses its own instead", async () => {
  const root = mkdtempSync(join(tmpdir(), "effect-ci-node-")), project = join(root, "project"), home = join(root, "home"), files = new Map<string, Buffer>()
  const asked: string[] = []
  const server = createServer((request, response) => {
    asked.push(request.url!)
    const file = files.get(request.url!)
    response.writeHead(file ? 200 : 404).end(file)
  })
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done))
  const dist = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const publish = (version: string, sum?: string) => {
    const name = `node-v${version}-${process.platform}-${process.arch}`, bin = join(root, name, "bin")
    mkdirSync(bin, { recursive: true })
    writeFileSync(join(bin, "node"), `#!/bin/sh\necho ${version}\n`)
    chmodSync(join(bin, "node"), 0o755)
    const archive = execFileSync("tar", ["-cz", "-C", root, name])
    files.set(`/v${version}/${name}.tar.gz`, archive)
    files.set(`/v${version}/SHASUMS256.txt`, Buffer.from(`${sum ?? createHash("sha256").update(archive).digest("hex")}  ${name}.tar.gz\n`))
  }
  try {
    for (const version of ["26.13.0", "26.14.0"]) publish(version)
    publish("25.0.0", "0".repeat(64))
    files.set("/index.json", Buffer.from(JSON.stringify(["26.14.0", "26.13.0", "25.0.0", "23.0.0"].map(version => ({ version: `v${version}`, lts: false })))))
    const install = (files: Record<string, string>, folder = ".") => {
      rmSync(project, { recursive: true, force: true })
      for (const [path, text] of Object.entries(files)) { mkdirSync(dirname(join(project, path)), { recursive: true }); writeFileSync(join(project, path), text) }
      mkdirSync(project, { recursive: true })
      asked.length = 0
      return installProjectNode({ root: project, folder, home, dist, own: { version: "24.20.0", lts: "Krypton" } })
    }
    const current = () => existsSync(join(home, "current")) ? readlinkSync(join(home, "current")) : undefined

    assert.equal((await install({})).line, "node: 24.20.0, the host's: the project names none")
    assert.equal((await install({ ".nvmrc": "24" })).line, "node: 24.20.0, the host's: .nvmrc asks for Node.js 24")
    assert.deepEqual([asked, current()], [[], undefined])

    assert.equal((await install({ ".node-version": "26.13.0\n" })).line, "node: 26.13.0, installed: .node-version asks for Node.js 26.13.0")
    assert.equal(execFileSync(join(home, "current/bin/node"), { encoding: "utf8" }), "26.13.0\n")
    // A range is what is already here, not a newer release: what is installed was built on it.
    assert.equal((await install({ "package.json": '{"engines":{"node":"^26.1.0"}}' })).line, "node: 26.13.0, already here: package.json (engines) asks for Node.js ^26.1.0")
    assert.deepEqual(asked, [])
    assert.equal((await install({ ".node-version": "24", "apps/web/.node-version": "26.14.0" }, "apps/web")).version, "26.14.0")
    assert.equal(current(), "26.14.0")
    await install({ ".node-version": "24" })
    assert.equal(current(), undefined, "another project's Node.js isn't left first")

    for (const [version, why] of [["99", /^\.node-version asks for Node\.js 99, and nodejs\.org has no such version$/], ["iron", /^\.node-version asks for Node\.js iron, which is no version$/],
      ["25", /its hash differs/], ["23", /v23\.0\.0\/.* can't be downloaded \(HTTP 404\)$/]] as const) {
      await assert.rejects(install({ ".node-version": version }), error => error instanceof NodeUnavailable && why.test(error.message), version)
    }
    assert.equal(existsSync(join(home, "25.0.0")), false)
  } finally {
    server.close()
    rmSync(root, { recursive: true, force: true })
  }
})
