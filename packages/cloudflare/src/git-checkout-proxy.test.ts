import assert from "node:assert/strict"
import test from "node:test"
import { authenticatedGitFailure, gitCheckoutRequest, githubCheckoutRepository, PackFill, prefetchCheckout, checkoutBaseline, checkoutPackKey } from "./git-checkout-proxy.ts"

const repository = "https://github.com/owner/private.git"
const token = "host-only-secret-canary"
const url = "http://github-checkout.ci/owner/private.git/info/refs?service=git-upload-pack"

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
test("a depth-1 fetch of exact commits reaches upstream once per repository, in one canonical form; any negotiation goes upstream as sent", async () => {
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
    return new Response(`pack for ${new URL(incoming.url).pathname} ${body.includes("sideband-all") ? "sidebanded" : "plain"}`, { headers: { "content-type": "application/x-git-upload-pack-result" } })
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
  assert.equal(sidebanded.every(({ text }) => text.endsWith("sidebanded")), true, "a Git that asks for sideband-all gets that framing")
  assert.equal(upstreamBodies.length, 2, "sideband-all is its own pack, fetched once, concurrent fetches included")
  await fetchFrom(other, git239)
  assert.equal(upstreamBodies.length, 3, "another repository's fetch of the same commit is its own")
  for (const body of [negotiated, shallow, filtered]) {
    await fetchFrom(artifacts, body)
    await fetchFrom(artifacts, body)
    assert.equal(upstreamBodies.at(-1), body, "a fetch that negotiates, deepens a shallow repository or filters goes upstream as sent")
  }
  assert.equal(upstreamBodies.length, 9, "and every time")
  // The v2 advertisement is Artifacts' capabilities (0.4-0.6 s a round-trip): asked once.
  const advertise = (protocol?: string) => gitCheckoutRequest(new Request(`http://github-checkout.ci${new URL(artifacts).pathname}/info/refs?service=git-upload-pack`, {
    headers: protocol ? { "git-protocol": protocol } : {},
  }), artifacts, token, async () => {
    upstreamBodies.push("advertisement")
    return new Response(protocol ? "version 2" : "refs", { headers: { "content-type": "application/x-git-upload-pack-advertisement" } })
  }, cache).then(async response => [response.headers.get("content-type"), await response.text()])
  assert.deepEqual(await advertise("version=2"), ["application/x-git-upload-pack-advertisement", "version 2"])
  assert.deepEqual(await advertise("version=2"), ["application/x-git-upload-pack-advertisement", "version 2"])
  assert.equal(upstreamBodies.length, 10, "the v2 capabilities are fetched once")
  await advertise()
  await advertise()
  assert.equal(upstreamBodies.length, 12, "a v0 advertisement lists refs: always upstream")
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
    return new Response(advertisement ? "version 2" : "the pack", { headers: { "content-type": `application/x-git-upload-pack-${advertisement ? "advertisement" : "result"}` } })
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
  assert.equal(await (await caps).text(), "version 2")
  assert.equal(await (await pack).text(), "the pack")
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

test("a prefetch of a stored pack reads nothing: each check pulls the pack once, through its own fetch", async () => {
  const repository = "https://0db135ec469e2f216fcea26426f29755.artifacts.cloudflare.net/git/acme-ci/demo.git"
  const sha = "f".repeat(40)
  const taken: string[] = []
  const stored = await checkoutPackKey(repository, sha)
  const cache = { take: async (key: string) => { taken.push(key); return new Uint8Array([1]) }, put: async () => {}, release: async () => {}, has: async (key: string) => key === stored }
  await prefetchCheckout(repository, sha, token, cache, async () => { throw new Error("no upstream") })
  assert.deepEqual(taken, [], "nothing taken: the pack isn't pulled through the store for nothing")
})
