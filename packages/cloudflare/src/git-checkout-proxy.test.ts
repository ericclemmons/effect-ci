import assert from "node:assert/strict"
import test from "node:test"
import { execFile, execFileSync, spawn } from "node:child_process"
import { promisify } from "node:util"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { authenticatedGitFailure, gitCheckoutRequest, githubCheckoutRepository, PackFill, prefetchCheckout, checkoutBaseline, checkoutPackKey, pinMainBase, type GitPackCache } from "./git-checkout-proxy.ts"

const repository = "https://github.com/owner/private.git"
const token = "host-only-secret-canary"
const url = "http://github-checkout.ci/owner/private.git/info/refs?service=git-upload-pack"

const framed = (line: string) => `${(line.length + 4).toString(16).padStart(4, "0")}${line}`
const capabilitiesAnswer = `${framed("version 2\n")}${framed("fetch=shallow\n")}0000`
/** A fetch's answer as Git frames it, with a pack that says `says`. */
const packAnswer = (says: string, sidebandAll = false) => `${framed(`${sidebandAll ? "\x01" : ""}packfile\n`)}${framed(`\x02counting\n`)}${framed(`\x01PACK ${says}`)}0000`

test("safe Git failure categories never include reflected tokens or arbitrary output", () => {
  assert.equal(authenticatedGitFailure("clone", `fatal: ${token} requested URL returned error: 403`).message, "Authenticated git clone failed (HTTP 403)")
  assert.equal(authenticatedGitFailure("clone", `destination ${token} already exists and is not an empty directory`).message, "Authenticated git clone failed (destination is not empty)")
  assert.equal(authenticatedGitFailure("fetch", token).message, "Authenticated git fetch failed")
})

test("compressed Git upload-pack requests retain their encoding without forwarding arbitrary headers", async () => {
  const bytes = new Uint8Array([31, 139, 8, 0])
  const response = await gitCheckoutRequest(new Request("http://github-checkout.ci/owner/private.git/git-upload-pack", {
    method: "POST", headers: { "content-type": "application/x-git-upload-pack-request", "content-encoding": "gzip", cookie: token }, body: bytes,
  }), repository, token, async (incoming) => {
    assert.equal(incoming.headers.get("content-encoding"), "gzip")
    assert.equal(incoming.headers.get("cookie"), null)
    assert.deepEqual(new Uint8Array(await incoming.arrayBuffer()), bytes)
    return new Response("pack", { headers: { "content-type": "application/x-git-upload-pack-result" } })
  })
  assert.equal(response.status, 200)
})

test("GitHub smart HTTP authenticates only upstream and strips all response metadata", async () => {
  for (const method of ["GET", "POST"]) {
    const request = method === "GET" ? new Request(url) : new Request("http://github-checkout.ci/owner/private.git/git-upload-pack", { method, headers: { "content-type": "application/x-git-upload-pack-request", "git-protocol": "version=2", cookie: "untrusted" }, body: "0000" })
    const type = method === "GET" ? "application/x-git-upload-pack-advertisement" : "application/x-git-upload-pack-result"
    const result = await gitCheckoutRequest(request, repository, token, async (incoming) => {
      assert.equal(incoming.url, request.url.replace("http://github-checkout.ci", "https://github.com"))
      assert.equal(incoming.headers.get("authorization"), `Basic ${btoa(`x-access-token:${token}`)}`)
      assert.equal(incoming.headers.get("cookie"), null)
      assert.equal(incoming.redirect, "manual")
      if (method === "POST") assert.equal(await incoming.text(), "0000")
      return new Response("packet bytes", { headers: { "content-type": type, "set-cookie": token, "x-reflected-auth": token } })
    })
    assert.equal(await result.text(), "packet bytes")
    assert.equal(result.headers.get("set-cookie"), null)
    assert.equal(result.headers.get("x-reflected-auth"), null)
    assert.equal(result.headers.get("cache-control"), "no-store")
  }
})

test("GitHub credential proxy rejects other repositories, push, redirects and reflected errors", async () => {
  let calls = 0
  const upstream = async () => { calls++; return new Response(token, { status: 302, headers: { location: "https://attacker.invalid", "x-auth": token } }) }
  for (const request of [
    new Request(url.replace("owner/private", "other/private")),
    new Request(url.replace("github-checkout.ci", "attacker.invalid")),
    new Request(url + "&extra=1"),
    new Request(url, { headers: { authorization: "Bearer placeholder" } }),
    new Request(url.replace("git-upload-pack", "git-receive-pack")),
    new Request(url, { method: "DELETE" }),
  ]) assert.equal((await gitCheckoutRequest(request, repository, token, upstream)).status, 403)
  assert.equal(calls, 0)
  const redirected = await gitCheckoutRequest(new Request(url), repository, token, upstream)
  assert.equal(redirected.status, 502)
  assert.ok(!(await redirected.text()).includes(token))
  assert.equal(redirected.headers.get("location"), null)
  const failed = await gitCheckoutRequest(new Request(url), repository, token, async () => { throw new Error(token) })
  assert.ok(!(await failed.text()).includes(token))
  const reflected = await gitCheckoutRequest(new Request(url), repository, token, async () => new Response(token))
  assert.equal(reflected.status, 502)
  assert.ok(!(await reflected.text()).includes(token))
})

test("authenticated source URL cannot contain credentials, query, fragments or alternate hosts", () => {
  assert.equal(githubCheckoutRepository(repository), "owner/private.git")
  assert.equal(githubCheckoutRepository(repository.slice(0, -4)), "owner/private.git")
  for (const value of ["https://token@github.com/owner/private.git", repository + "?token=secret", repository + "#x", "http://github.com/owner/private.git", "https://evil.invalid/owner/private.git", "https://github.com/../private.git"]) assert.throws(() => githubCheckoutRepository(value))
})

// Lever (c): a run's checks each fetch the same commit at depth 1, at once (6-9 s each from
// Artifacts; 3.4-4.5 s for the plan's lone fetch). That pack is fixed by the commits wanted, so
// the plan's fetch serves the rest, whichever Git version each Container runs.
test("a fetch fixed by its arguments reaches upstream once per repository, in one canonical form; a filter goes upstream as sent", async () => {
  const pkt = (line: string) => `${(line.length + 4).toString(16).padStart(4, "0")}${line}`
  const sha = "c".repeat(40)
  const fetchBody = (agent: string | undefined, ...lines: string[]) => `${pkt("command=fetch\n")}${agent ? pkt(`agent=${agent}\n`) : ""}${pkt("object-format=sha1\n")}0001${lines.map(line => pkt(`${line}\n`)).join("")}0000`
  // What git 2.39 (Debian) and 2.54 send for `git fetch --no-tags --depth=1 <remote> <sha>` (GIT_TRACE_PACKET).
  const git239 = fetchBody("git/2.39.5", "thin-pack", "no-progress", "ofs-delta", "deepen 1", `want ${sha}`, "done")
  const git239b = fetchBody("git/2.39.2", "thin-pack", "no-progress", "ofs-delta", "deepen 1", `want ${sha}`, "done")
  const git254 = fetchBody("git/2.54.0-Darwin", "thin-pack", "no-progress", "ofs-delta", "sideband-all", "deepen 1", `want ${sha}`, "done")
  const negotiated = fetchBody("git/2.39.5", "thin-pack", "ofs-delta", `want ${sha}`, `have ${"d".repeat(40)}`, "done")
  const shallow = fetchBody("git/2.39.5", "thin-pack", "ofs-delta", "deepen 1", `shallow ${"d".repeat(40)}`, `want ${sha}`, "done")
  const filtered = fetchBody("git/2.39.5", "thin-pack", "ofs-delta", "deepen 1", "filter blob:none", `want ${sha}`, "done")
  const artifacts = "https://0db135ec469e2f216fcea26426f29755.artifacts.cloudflare.net/git/acme-ci/demo.git"
  const other = "https://0db135ec469e2f216fcea26426f29755.artifacts.cloudflare.net/git/acme-ci/other.git"
  const fills = new Map<string, PackFill>()
  const fill = (key: string) => fills.get(key) ?? fills.set(key, new PackFill((() => { let pack: Uint8Array | undefined; return { read: () => pack, write: (bytes: Uint8Array) => { pack = bytes } } })())).get(key)!
  const cache = { take: async (key: string) => fill(key).take(), put: async (key: string, pack: Uint8Array) => fill(key).put(pack), release: async (key: string) => fill(key).release() }
  const upstreamBodies: string[] = []
  const upstream = async (incoming: Request) => {
    const body = await incoming.text()
    upstreamBodies.push(body)
    return new Response(packAnswer(`pack for ${new URL(incoming.url).pathname} ${body.includes("sideband-all") ? "sidebanded" : "plain"}`, body.includes("sideband-all")), { headers: { "content-type": "application/x-git-upload-pack-result" } })
  }
  const fetchFrom = async (repository: string, body: string) => {
    const path = new URL(repository).pathname
    const response = await gitCheckoutRequest(new Request(`http://github-checkout.ci${path}/git-upload-pack`, {
      method: "POST", headers: { "content-type": "application/x-git-upload-pack-request", "git-protocol": "version=2" }, body,
    }), repository, token, upstream, cache)
    return { status: response.status, text: await response.text() }
  }
  // The plan's Git fetches first; the run's checks, with another Git version, start together.
  const first = await fetchFrom(artifacts, git239)
  assert.equal(upstreamBodies[0], fetchBody(undefined, "thin-pack", "no-progress", "ofs-delta", "deepen 1", `want ${sha}`, "done"), "upstream sees the canonical request, not the asking Git's agent")
  for (const check of await Promise.all([1, 2, 3].map(() => fetchFrom(artifacts, git239b)))) assert.deepEqual(check, first, "the same pack, for another Git version")
  assert.equal(upstreamBodies.length, 1, "later fetches of the commit never reach Artifacts")
  const sidebanded = await Promise.all([1, 2].map(() => fetchFrom(artifacts, git254)))
  assert.equal(sidebanded.every(({ text }) => text.includes("sidebanded")), true, "a Git that asks for sideband-all gets that framing")
  assert.equal(upstreamBodies.length, 2, "sideband-all is its own pack, fetched once, concurrent fetches included")
  await fetchFrom(other, git239)
  assert.equal(upstreamBodies.length, 3, "another repository's fetch of the same commit is its own")
  // Haves and shallows are arguments too: commits never change, so neither does the response.
  for (const body of [negotiated, shallow]) {
    await fetchFrom(artifacts, body)
    await fetchFrom(artifacts, body)
  }
  assert.equal(upstreamBodies.length, 5, "a fetch that negotiates or deepens a shallow repository is fetched once too")
  assert.equal(upstreamBodies.at(-2), fetchBody(undefined, "thin-pack", "no-progress", "ofs-delta", `want ${sha}`, `have ${"d".repeat(40)}`, "done"), "in the canonical form")
  await fetchFrom(artifacts, filtered)
  await fetchFrom(artifacts, filtered)
  assert.equal(upstreamBodies.at(-1), filtered, "a filtered fetch goes upstream as sent")
  assert.equal(upstreamBodies.length, 7, "and every time")
  const before = upstreamBodies.length
  // The v2 advertisement is Artifacts' capabilities (0.4-0.6 s a round-trip): asked once.
  const advertise = (protocol?: string) => gitCheckoutRequest(new Request(`http://github-checkout.ci${new URL(artifacts).pathname}/info/refs?service=git-upload-pack`, {
    headers: protocol ? { "git-protocol": protocol } : {},
  }), artifacts, token, async () => {
    upstreamBodies.push("advertisement")
    return new Response(protocol ? capabilitiesAnswer : "refs", { headers: { "content-type": "application/x-git-upload-pack-advertisement" } })
  }, cache).then(async response => [response.headers.get("content-type"), await response.text()])
  assert.deepEqual(await advertise("version=2"), ["application/x-git-upload-pack-advertisement", capabilitiesAnswer])
  assert.deepEqual(await advertise("version=2"), ["application/x-git-upload-pack-advertisement", capabilitiesAnswer])
  assert.equal(upstreamBodies.length, before + 1, "the v2 capabilities are fetched once")
  await advertise()
  await advertise()
  assert.equal(upstreamBodies.length, before + 3, "a v0 advertisement lists refs: always upstream")
})

test("only a whole pack, or v2's capabilities, is stored for the next check", async () => {
  const repository = "https://0db135ec469e2f216fcea26426f29755.artifacts.cloudflare.net/git/acme-ci/demo.git", path = new URL(repository).pathname
  const kept = async (answer: string, advertisement = false) => {
    let stored = 0, released = 0
    const response = await gitCheckoutRequest(new Request(`http://github-checkout.ci${path}/${advertisement ? "info/refs?service=git-upload-pack" : "git-upload-pack"}`, advertisement
      ? { headers: { "git-protocol": "version=2" } }
      : { method: "POST", headers: { "content-type": "application/x-git-upload-pack-request", "git-protocol": "version=2" }, body: `${framed("command=fetch\n")}0001${framed(`want ${"e".repeat(40)}\n`)}${framed("done\n")}0000` }),
    repository, "test-token", async () => new Response(answer, { headers: { "content-type": `application/x-git-upload-pack-${advertisement ? "advertisement" : "result"}` } }),
    { take: async () => undefined, put: async () => { stored++ }, release: async () => { released++ } })
    assert.equal(await response.text(), answer, "Git reads what Artifacts said")
    assert.equal(stored + released, 1, "stored or handed back")
    return stored === 1
  }
  const whole = packAnswer("the pack")
  assert.equal(await kept(whole), true)
  assert.equal(await kept(packAnswer("the pack", true)), true, "every line banded")
  assert.equal(await kept(`${framed("acknowledgments\n")}${framed("ready\n")}0001${whole}`), true, "after a negotiation")
  for (const [bad, why] of [[`${framed("ERR upload-pack: not our ref\n")}`, "an error alone"], [`${framed("ERR upload-pack: not our ref\n")}0000`, "an error, ended"],
    [`${framed("\x03not our ref\n")}0000`, "the error band"], [whole.replace("0000", `${framed("\x03died\n")}0000`), "an error after the pack began"],
    [whole.slice(0, -4), "no end"], [whole.slice(0, -9), "cut off"], [`${framed("acknowledgments\n")}${framed("NAK\n")}0000`, "no pack"], ["0000", "nothing"], ["", "empty"],
    [whole.replace("PACK", "JUNK"), "not a pack"]] as const) assert.equal(await kept(bad), false, why)
  assert.equal(await kept(capabilitiesAnswer, true), true)
  assert.equal(await kept(`${framed("# service=git-upload-pack\n")}0000${capabilitiesAnswer}`, true), true, "after the service's name")
  for (const bad of [capabilitiesAnswer.slice(0, -4), `${framed("ERR busy\n")}0000`, ""]) assert.equal(await kept(bad, true), false)
})

test("a pack's fetch that fails hands the key back: the waiting checks fetch for themselves, the next one fills it", async () => {
  let pack: Uint8Array | undefined
  const fill = new PackFill({ read: () => pack, write: bytes => { pack = bytes } }, 50)
  assert.equal(await fill.take(), undefined, "the first take fetches")
  const waiting = fill.take()
  fill.release()
  assert.equal(await waiting, undefined, "released: the waiter fetches itself")
  assert.equal(await fill.take(), undefined, "the next take fills it")
  const late = fill.take()
  fill.put(new Uint8Array([1]))
  assert.deepEqual(await late, new Uint8Array([1]))
  const stalled = new PackFill({ read: () => undefined, write: () => {} }, 20)
  await stalled.take()
  assert.equal(await stalled.take(), undefined, "a filler that never answers holds the others at most the wait")
})

// The plan's own fetch (3.4-4.5 s from Artifacts) overlaps its Container's start: the host
// prefetches the commit while the Container starts, and the checkout reads that fill.
test("a prefetch started with the Container is what the checkout's fetch reads: Artifacts is asked once", async () => {
  const pkt = (line: string) => `${(line.length + 4).toString(16).padStart(4, "0")}${line}`
  const sha = "e".repeat(40)
  const repository = "https://0db135ec469e2f216fcea26426f29755.artifacts.cloudflare.net/git/acme-ci/demo.git"
  const fills = new Map<string, PackFill>()
  const fill = (key: string) => fills.get(key) ?? fills.set(key, new PackFill((() => { let pack: Uint8Array | undefined; return { read: () => pack, write: (bytes: Uint8Array) => { pack = bytes } } })())).get(key)!
  const cache = { take: async (key: string) => fill(key).take(), put: async (key: string, pack: Uint8Array) => fill(key).put(pack), release: async (key: string) => fill(key).release() }
  const asked: string[] = []
  let arrive!: () => void
  const slow = new Promise<void>(resolve => { arrive = resolve })
  const upstream = async (incoming: Request) => {
    const advertisement = incoming.method === "GET"
    asked.push(advertisement ? "capabilities" : "pack")
    if (!advertisement) await slow
    return new Response(advertisement ? capabilitiesAnswer : packAnswer("the pack", true), { headers: { "content-type": `application/x-git-upload-pack-${advertisement ? "advertisement" : "result"}` } })
  }
  const prefetch = prefetchCheckout(repository, sha, token, cache, upstream)
  const path = new URL(repository).pathname
  // Git, in the started Container, asks while the prefetch is still downloading.
  const caps = gitCheckoutRequest(new Request(`http://github-checkout.ci${path}/info/refs?service=git-upload-pack`, { headers: { "git-protocol": "version=2" } }), repository, token, upstream, cache)
  const pack = gitCheckoutRequest(new Request(`http://github-checkout.ci${path}/git-upload-pack`, {
    method: "POST", headers: { "content-type": "application/x-git-upload-pack-request", "git-protocol": "version=2" },
    body: `${pkt("command=fetch\n")}${pkt("agent=git/2.39.5\n")}${pkt("object-format=sha1\n")}0001${["thin-pack", "no-progress", "ofs-delta", "sideband-all", "deepen 1", `want ${sha}`, "done"].map(line => pkt(`${line}\n`)).join("")}0000`,
  }), repository, token, upstream, cache)
  await new Promise(resolve => setTimeout(resolve, 5))
  arrive()
  await prefetch
  assert.equal(await (await caps).text(), capabilitiesAnswer)
  assert.equal(await (await pack).text(), packAnswer("the pack", true))
  assert.deepEqual(asked.sort(), ["capabilities", "pack"], "the checkout's requests wait on the prefetch, not on Artifacts")
  await prefetchCheckout(repository, "not-a-commit", token, cache, upstream)
  assert.equal(asked.length, 2, "only an exact commit is prefetched")
})

test("a checkout's baseline is its nearest stored ancestor, only when its own pack isn't stored", async () => {
  const repository = "https://0db135ec469e2f216fcea26426f29755.artifacts.cloudflare.net/git/acme-ci/demo.git"
  const [revision, parent, grandparent] = ["a", "b", "c"].map(letter => letter.repeat(40))
  const stored = new Set<string>()
  const cache = { take: async () => undefined, put: async () => {}, release: async () => {}, has: async (key: string) => stored.has(key) }
  assert.equal(await checkoutBaseline(repository, revision!, [parent!, grandparent!], cache), undefined, "nothing stored")
  stored.add(await checkoutPackKey(repository, grandparent!))
  assert.equal(await checkoutBaseline(repository, revision!, [parent!, grandparent!], cache), grandparent)
  stored.add(await checkoutPackKey(repository, parent!))
  assert.equal(await checkoutBaseline(repository, revision!, [parent!, grandparent!], cache), parent, "the nearest")
  stored.add(await checkoutPackKey(repository, revision!))
  assert.equal(await checkoutBaseline(repository, revision!, [parent!, grandparent!], cache), undefined, "its own pack: no delta")
})

test("a checkout reads no commit further back than its nearest stored ancestor", async () => {
  const repository = "https://0db135ec469e2f216fcea26426f29755.artifacts.cloudflare.net/git/acme-ci/demo.git"
  const parents = Array.from({ length: 20 }, (_, back) => (back + 1).toString(16).padStart(40, "0")), stored = new Set([await checkoutPackKey(repository, parents[4]!)])
  const cache = { take: async () => undefined, put: async () => {}, release: async () => {}, has: async (key: string) => stored.has(key) }
  let read = 0
  const ancestors = async function* () { for (const parent of parents) { read++; yield parent } }
  assert.equal(await checkoutBaseline(repository, "f".repeat(40), ancestors(), cache), parents[4])
  assert.equal(read, 5)
  stored.add(await checkoutPackKey(repository, "f".repeat(40)))
  assert.equal(await checkoutBaseline(repository, "f".repeat(40), ancestors(), cache), undefined)
  assert.equal(read, 5, "its own pack is stored: none is read")
  stored.clear()
  assert.equal(await checkoutBaseline(repository, "f".repeat(40), ancestors(), cache), undefined, "none stored: the whole commit is fetched")
  assert.equal(read, 25)
})

test("a prefetch of a stored pack reads nothing: each check pulls the pack once, through its own fetch", async () => {
  const repository = "https://0db135ec469e2f216fcea26426f29755.artifacts.cloudflare.net/git/acme-ci/demo.git"
  const sha = "f".repeat(40)
  const taken: string[] = []
  const stored = await checkoutPackKey(repository, sha)
  const cache = { take: async (key: string) => { taken.push(key); return new Uint8Array([1]) }, put: async () => {}, release: async () => {}, has: async (key: string) => key === stored }
  await prefetchCheckout(repository, sha, token, cache, async () => { throw new Error("no upstream") })
  assert.deepEqual(taken, [], "nothing taken: the pack isn't pulled through the store for nothing")
})

// Main's pack is the pinned base; a push's prefetch stores only the commits after it, in the exact
// request a checkout's Git then sends (`shallow B`, `want R`, `have B`): its checks' fetches never
// reach upstream, and pull 32-636 KiB at push instead of the 16 MB pack. Real Git both sides.
test("a push's prefetch from main's pinned base is what a real checkout's Git fetches: no upstream request", { timeout: 60_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "base-delta-"))
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" }).trim()
  try {
    execFileSync("git", ["init", "-q", "-b", "main", join(dir, "src")])
    const src = join(dir, "src")
    const commit = (file: string, size: number) => { execFileSync("sh", ["-c", `head -c ${size} /dev/urandom > ${file}`], { cwd: src }); git(src, "add", "."); git(src, "commit", "-qm", file); return git(src, "rev-parse", "HEAD") }
    const main = commit("big", 512 * 1024)
    const pushed = commit("small", 1024)
    git(dir, "clone", "-q", "--bare", src, "repo.git")
    git(join(dir, "repo.git"), "config", "uploadpack.allowAnySHA1InWant", "true")
    const repository = "https://0db135ec469e2f216fcea26426f29755.artifacts.cloudflare.net/git/acme-ci/repo.git"
    // Upstream: real `git http-backend` (advertising sideband-all, as Artifacts does).
    const upstreamAsks: string[] = []
    const upstream = async (request: Request) => {
      const url = new URL(request.url)
      const body = new Uint8Array(await request.arrayBuffer())
      upstreamAsks.push(`${request.method} ${url.pathname}`)
      const cgi = spawn("git", ["http-backend"], { env: { ...process.env, GIT_PROJECT_ROOT: dir, GIT_HTTP_EXPORT_ALL: "1", GIT_TEST_SIDEBAND_ALL: "1",
        PATH_INFO: url.pathname.replace("/git/acme-ci", ""), QUERY_STRING: url.search.slice(1), REQUEST_METHOD: request.method,
        CONTENT_TYPE: request.headers.get("content-type") ?? "", GIT_PROTOCOL: request.headers.get("git-protocol") ?? "", CONTENT_LENGTH: String(body.byteLength) } })
      const out: Buffer[] = [], said: Buffer[] = []
      cgi.stderr.on("data", (chunk: Buffer) => { said.push(chunk) })
      const ended = new Promise<number | null>((resolve, reject) => {
        cgi.on("error", reject).on("close", resolve)
        // Git may end before it read everything: its exit code and output say whether that was a failure.
        cgi.stdin.on("error", (error: NodeJS.ErrnoException) => { if (error.code !== "EPIPE") reject(error) })
      })
      cgi.stdin.end(body)
      cgi.stdout.on("data", (chunk: Buffer) => { out.push(chunk) })
      assert.equal(await ended, 0, `git http-backend: ${Buffer.concat(said)}`)
      const all = Buffer.concat(out)
      const split = all.indexOf("\r\n\r\n")
      const headers = Object.fromEntries(all.subarray(0, split).toString().split("\r\n").map((line: string) => line.split(": ") as [string, string]))
      return new Response(all.subarray(split + 4), { status: Number(headers.Status?.slice(0, 3) ?? 200), headers: { "content-type": headers["Content-Type"] ?? "" } })
    }
    const fills = new Map<string, PackFill>()
    const stored = new Map<string, Uint8Array>()
    const fill = (key: string) => fills.get(key) ?? fills.set(key, new PackFill({ read: () => stored.get(key), write: bytes => { stored.set(key, bytes) } })).get(key)!
    const cache: GitPackCache = { take: async key => fill(key).take(), put: async (key, pack) => fill(key).put(pack), release: async key => fill(key).release(), has: async key => stored.has(key) }
    const pins: string[] = []
    let base: string | undefined
    const basePins = { pin: async (key: string) => { pins.push(`pin ${key}`) }, unpin: async (key: string) => { pins.push(`unpin ${key}`) },
      swap: async (_repository: string, next: string) => { const previous = base; base = next; return previous } }
    // Main lands: its pack is pinned.
    await pinMainBase(repository, main, token, cache, basePins, upstream)
    assert.deepEqual(pins, [`pin ${await checkoutPackKey(repository, main)}`])
    // A push: from the pinned base, only the delta.
    const baseline = await checkoutBaseline(repository, pushed, [main], cache)
    assert.equal(baseline, main)
    const fullPack = stored.get(await checkoutPackKey(repository, main))!.byteLength
    const sizes = new Map(stored)
    await prefetchCheckout(repository, pushed, token, cache, upstream, baseline)
    const deltas = [...stored].filter(([key]) => !sizes.has(key)).map(([, bytes]) => bytes.byteLength)
    assert.equal(deltas.length, 2, "both framings of the delta")
    assert.ok(deltas.every(size => size < fullPack / 10), `the delta (${deltas}) is a fraction of the base (${fullPack})`)
    // A check's checkout, through the proxy, as WorkspaceContainer.checkout runs it.
    const server = createServer(async (incoming, outgoing) => {
      const chunks: Buffer[] = []
      for await (const chunk of incoming) chunks.push(chunk as Buffer)
      const response = await gitCheckoutRequest(new Request(`http://github-checkout.ci${incoming.url}`, {
        method: incoming.method ?? "GET", headers: Object.entries(incoming.headers).flatMap(([name, value]) => typeof value === "string" ? [[name, value] as [string, string]] : []),
        ...(incoming.method === "POST" ? { body: Buffer.concat(chunks) } : {}),
      }), repository, token, upstream, cache)
      outgoing.writeHead(response.status, Object.fromEntries(response.headers))
      outgoing.end(Buffer.from(await response.arrayBuffer()))
    })
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
    try {
      const remote = `http://127.0.0.1:${(server.address() as { port: number }).port}/git/acme-ci/repo.git`
      const asked = upstreamAsks.length
      const work = join(dir, "work")
      execFileSync("git", ["init", "-q", work])
      // Async: the proxy answers in this process.
      const fetchVia = (...args: string[]) => promisify(execFile)("git", ["-C", work, "fetch", "-q", "--no-tags", ...args])
      await fetchVia("--depth=1", remote, `${baseline}:refs/effect-ci/baseline`)
      await fetchVia(remote, pushed)
      git(work, "checkout", "-q", pushed)
      assert.equal(git(work, "rev-parse", "HEAD"), pushed)
      git(work, "fsck", "--no-progress")
      const whole = join(dir, "whole")
      git(dir, "clone", "-q", join(dir, "src"), whole)
      for (const listed of ["HEAD^{tree}", "HEAD:big", "HEAD:small"]) assert.equal(git(work, "rev-parse", listed), git(whole, "rev-parse", listed))
      assert.equal(git(work, "status", "--porcelain"), "")
      for (const file of ["big", "small"]) assert.deepEqual(readFileSync(join(work, file)), readFileSync(join(whole, file)), `${file} is the same, byte for byte`)
      assert.deepEqual(upstreamAsks.slice(asked), [], "the checkout's fetches never reach upstream")
    } finally { server.close() }
    // Main moves to the pushed commit: it is pinned, the old base unpinned.
    await pinMainBase(repository, pushed, token, cache, basePins, upstream)
    assert.deepEqual(pins.slice(1), [`pin ${await checkoutPackKey(repository, pushed)}`, `unpin ${await checkoutPackKey(repository, main)}`])
    // A failed fetch pins nothing.
    const failing = async () => new Response("no", { status: 500 })
    await pinMainBase(repository, "9".repeat(40), token, cache, basePins, failing)
    assert.equal(pins.length, 3, "nothing pinned without its pack")
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

/** Main's base and a line of commits after it, as the host keeps them, with what a checkout reads counted. */
const baseLine = async () => {
  const { baseRefreshAfter } = await import("./git-checkout-proxy.ts")
  const repository = "https://0db135ec469e2f216fcea26426f29755.artifacts.cloudflare.net/git/acme-ci/demo.git"
  const hash = (n: number) => n.toString(16).padStart(40, "0"), main = (n: number) => hash(100 + n)
  const stored = new Set([await checkoutPackKey(repository, main(0))]), list: { base: string | undefined; landed: Record<string, number>; pushed: Record<string, number> } = { base: main(0), landed: {}, pushed: {} }
  let read = 0, unreadable = false
  const line = async () => { if (unreadable) throw Error("storage"); return list.base === undefined ? undefined : { commit: list.base, after: { ...list.pushed, ...list.landed } } }
  const cache: GitPackCache = { take: async () => undefined, put: async key => { stored.add(key) }, release: async () => {}, has: async key => stored.has(key), base: line,
    pushed: async (_repository, base, commit, distance) => { if (base === list.base) list.pushed[commit] = distance } }
  const pins = { pin: async () => {}, unpin: async () => {}, current: line, landed: async (_repository: string, base: string, commit: string, distance: number) => { if (base === list.base) list.landed[commit] = distance },
    swap: async (_repository: string, next: string) => { const previous = list.base; Object.assign(list, { base: next, landed: {}, pushed: {} }); return previous } }
  const upstream = async () => new Response("unavailable", { status: 503 })
  const from = async function* (parents: ReadonlyArray<string>) { for (const parent of parents.slice(0, 20)) { read++; yield parent } }
  const reads = async <A>(work: Promise<A>): Promise<readonly [A, number]> => { const before = read; return [await work, read - before] }
  return { repository, hash, main, stored, list, baseRefreshAfter, unreadable: () => { unreadable = true },
    /** Main's first parents before its nth commit, down to `oldest`. */
    before: (n: number, oldest = 0) => Array.from({ length: n - oldest }, (_, i) => main(n - 1 - i)),
    baseline: (commit: string, parents: ReadonlyArray<string>) => reads(checkoutBaseline(repository, commit, from(parents), cache)),
    lands: (commit: string, parents: ReadonlyArray<string>) => reads(pinMainBase(repository, commit, token, cache, pins, upstream, from(parents))) }
}

test("a push finds main's base in one read however many landings after it main is, and a branch's next push reads only its new commits", async () => {
  const { main, hash, before, baseline, lands, baseRefreshAfter } = await baseLine()
  for (let n = 1; n < baseRefreshAfter; n++) assert.deepEqual(await lands(main(n), before(n)), ["kept", 1], "a landing goes back to the one before it")
  assert.deepEqual(await baseline(main(9 + 1), before(10)), [main(0), 1], "ten after the base: one parent, not ten")
  assert.deepEqual(await baseline(main(10), before(10)), [main(0), 0], "the check asks after the push did: none")
  // A branch from main's ninth: its first push reads its own two commits and main's; its next one only what is new.
  assert.deepEqual(await baseline(hash(2), [hash(1), ...[main(9)], ...before(9)]), [main(0), 2])
  assert.deepEqual(await baseline(hash(3), [hash(2), hash(1), main(9), ...before(9)]), [main(0), 1])
  assert.deepEqual(await baseline(hash(11), Array.from({ length: 20 }, (_, i) => hash(i < 8 ? 10 - i : 200 + i))), [main(0), 8], "never pushed before: back to the last pushed one")
})

test("what came after a base is forgotten with it, and a list that is missing or can't be read is the walk it was", async () => {
  const { repository, main, hash, stored, list, before, baseline, lands, unreadable } = await baseLine()
  for (let n = 1; n < 6; n++) await lands(main(n), before(n))
  await baseline(hash(1), [main(5), ...before(5)])
  assert.equal(list.pushed[hash(1)], 6)
  // The base moves to a commit that hash(1) doesn't come after.
  stored.add(await checkoutPackKey(repository, main(20)))
  assert.equal((await lands(main(20), before(20, 9)))[0], "pinned")
  assert.deepEqual([list.landed, list.pushed], [{}, {}])
  stored.delete(await checkoutPackKey(repository, main(0)))
  assert.deepEqual(await baseline(hash(2), [hash(1), main(5), ...before(5)]), [undefined, 7], "from before the base: never the base, every parent is asked for")
  // A main rewritten since: what descends from the base still does, and the new commits are walked.
  assert.deepEqual(await baseline(hash(4), [hash(3), main(20)]), [main(20), 2])
  unreadable()
  assert.deepEqual(await baseline(hash(6), [hash(5), hash(4), hash(3), main(20)]), [main(20), 4], "no list: as far as a stored commit")
})

test("only a walk that reached main's base is remembered, and a base whose pack is gone ends no walk", async () => {
  const { repository, main, hash, stored, list, before, baseline, lands } = await baseLine()
  for (let n = 1; n < 6; n++) await lands(main(n), before(n))
  stored.add(await checkoutPackKey(repository, hash(1)))
  assert.deepEqual(await baseline(hash(2), [hash(1), main(5), ...before(5)]), [hash(1), 1], "another stored commit comes first")
  assert.deepEqual(list.pushed, {}, "and says nothing about main's base")
  // Twenty after the base starts from it, twenty-one doesn't.
  list.pushed[hash(30)] = 19
  assert.deepEqual(await baseline(hash(31), [hash(30)]), [main(0), 1])
  assert.deepEqual(await baseline(hash(32), [hash(31), hash(30)]), [undefined, 2])
  stored.delete(await checkoutPackKey(repository, main(0)))
  stored.add(await checkoutPackKey(repository, main(3)))
  assert.deepEqual(await baseline(hash(3), [main(5), ...before(5)]), [main(3), 3], "the walk goes on to the next stored commit")
})

test("main moving fast keeps a recent pinned base: no 16 MB read per landing; a stale base is replaced, the new one pinned before the old goes", async () => {
  const { baseRefreshAfter } = await import("./git-checkout-proxy.ts")
  const hash = (n: number) => n.toString(16).padStart(40, "0")
  const repository = "https://0db135ec469e2f216fcea26426f29755.artifacts.cloudflare.net/git/acme-ci/repo.git"
  const stored = new Set<string>()
  const cache: GitPackCache = { take: async () => undefined, put: async key => { stored.add(key) }, release: async () => {}, has: async key => stored.has(key) }
  const events: string[] = []
  let base: string | undefined = hash(100)
  stored.add(await checkoutPackKey(repository, base))
  const pins = { pin: async (key: string) => { events.push(`pin ${key}`) }, unpin: async (key: string) => { events.push(`unpin ${key}`) },
    swap: async (_repository: string, next: string) => { const previous = base; base = next; events.push(`swap ${next}`); return previous },
    current: async () => base === undefined ? undefined : { commit: base, after: {} } }
  let upstreamAsks = 0
  const upstream = async () => { upstreamAsks++; return new Response("unavailable", { status: 503 }) }
  // Main is `baseRefreshAfter` landings past the base: it keeps serving, nothing is read.
  const recent = Array.from({ length: 20 }, (_, index) => hash(100 + baseRefreshAfter - 1 - index))
  assert.equal(await pinMainBase(repository, hash(100 + baseRefreshAfter), token, cache, pins, upstream, recent), "kept")
  assert.deepEqual([upstreamAsks, events, base], [0, [], hash(100)])
  // One more landing: the base is stale, the new main's pack is read; with it unavailable, the old base stays.
  const stale = Array.from({ length: 20 }, (_, index) => hash(100 + baseRefreshAfter - index))
  await pinMainBase(repository, hash(101 + baseRefreshAfter), token, cache, pins, upstream, stale).catch(() => undefined)
  assert.ok(upstreamAsks > 0)
  assert.deepEqual([events, base], [[], hash(100)], "a base that failed to store never replaces the serving one")
  // Stored: pinned first, then the pointer moves, then the old base is let go.
  const next = hash(101 + baseRefreshAfter)
  stored.add(await checkoutPackKey(repository, next))
  assert.equal(await pinMainBase(repository, next, token, cache, pins, upstream, stale), "pinned")
  assert.deepEqual(events, [`pin ${await checkoutPackKey(repository, next)}`, `swap ${next}`, `unpin ${await checkoutPackKey(repository, hash(100))}`])
})
