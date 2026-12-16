// npm's staged publishing in front of a local registry such as Verdaccio.
// Verdaccio has no /-/stage routes, so this adds them the way the npm CLI
// (11.15+) calls them, and forwards every other request:
//
//   POST /-/stage/package/:name  npm stage publish: hold the upload, return a stageId
//   GET  /-/stage                npm stage list
//   POST /-/stage/:id/approve    npm stage approve: demand 2FA, then publish upstream
//   POST /-/stage/:id/reject     npm stage reject: demand 2FA, then drop the upload
//
// 2FA is npm's web flow: a 401 with authUrl and doneUrl. The CLI prints the
// authUrl and polls doneUrl until someone opens the authUrl (here, a GET marks it
// done; on npmjs.com it is your security key or authenticator).
//
//   node stage-registry.mjs <port> <upstream>
import { randomUUID } from "node:crypto"
import { createServer } from "node:http"

const [port = "4874", upstream = "http://localhost:4873"] = process.argv.slice(2)
const origin = `http://localhost:${port}`
const staged = new Map()
const challenges = new Map()

const body = async (request) => {
  const chunks = []
  for await (const chunk of request) chunks.push(chunk)
  return Buffer.concat(chunks)
}

const send = (response, status, value, headers = {}) => {
  response.writeHead(status, { "content-type": "application/json", ...headers })
  response.end(JSON.stringify(value))
}

const forward = async (request, response, path = request.url, method = request.method, payload) => {
  const headers = { ...request.headers, host: new URL(upstream).host, ...(payload ? { "content-type": "application/json" } : {}) }
  delete headers["content-length"]
  delete headers["npm-otp"]
  const hasBody = payload !== undefined || (method !== "GET" && method !== "HEAD")
  const result = await fetch(new URL(path, upstream), {
    method,
    headers,
    ...(hasBody ? { body: payload ?? await body(request) } : {}),
  })
  const text = Buffer.from(await result.arrayBuffer())
  // Tarball URLs in packuments point at the upstream; keep clients on this origin.
  const out = result.headers.get("content-type")?.includes("json") ? Buffer.from(text.toString().replaceAll(upstream, origin)) : text
  response.writeHead(result.status, { "content-type": result.headers.get("content-type") ?? "application/octet-stream" })
  response.end(out)
  return result.status
}

// The OTP is single-use: a challenge, then the token that the browser step releases.
const demandOtp = (request, response) => {
  const otp = request.headers["npm-otp"]
  if (otp && challenges.get(otp) === "used") return false
  if (otp && challenges.get(otp) === "done") {
    challenges.set(otp, "used")
    return true
  }
  const id = randomUUID()
  challenges.set(id, "pending")
  send(response, 401, {
    error: "This operation requires a one-time password.",
    authUrl: `${origin}/auth/${id}`,
    doneUrl: `${origin}/auth/${id}/done`,
  }, { "www-authenticate": "OTP" })
  return undefined
}

const handle = async (request, response) => {
  const { pathname } = new URL(request.url, origin)
  const parts = pathname.split("/").filter(Boolean).map(decodeURIComponent)

  if (parts[0] === "auth" && parts.length === 2) {
    if (challenges.get(parts[1]) === "pending") challenges.set(parts[1], "done")
    response.end("Two-factor authentication complete. Return to your terminal.\n")
  } else if (parts[0] === "auth" && parts[2] === "done") {
    challenges.get(parts[1]) === "done"
      ? send(response, 200, { token: parts[1] })
      : send(response, 202, {}, { "retry-after": "1" })
  } else if (request.method === "POST" && parts[0] === "-" && parts[1] === "stage" && parts[2] === "package") {
    // Staging needs publish rights but no 2FA: check the token against the upstream.
    const whoami = await fetch(new URL("/-/whoami", upstream), { headers: { authorization: request.headers.authorization ?? "" } })
    if (!whoami.ok) return send(response, 401, { error: "Unauthorized" })
    const manifest = JSON.parse((await body(request)).toString())
    const [version] = Object.keys(manifest.versions)
    // Staged and published versions share one index, as on npm.
    const published = await fetch(new URL(`/${encodeURIComponent(manifest.name)}`, upstream)).then((r) => r.ok ? r.json() : { versions: {} })
    if (published.versions[version] || [...staged.values()].some((s) => s.name === manifest.name && s.version === version)) {
      return send(response, 409, { error: `${manifest.name}@${version} is already staged or published` })
    }
    const stageId = randomUUID()
    const { username } = await whoami.json()
    staged.set(stageId, {
      manifest, name: manifest.name, version, tag: Object.keys(manifest["dist-tags"])[0],
      actor: username, createdAt: new Date().toISOString(), shasum: manifest.versions[version].dist.shasum,
    })
    send(response, 201, { stageId })
  } else if (request.method === "GET" && parts[0] === "-" && parts[1] === "stage" && parts.length === 2) {
    const items = [...staged].map(([id, { name, version, tag, actor, createdAt, shasum }]) =>
      ({ id, packageName: name, version, status: "pending", tag, createdAt, actor, shasum }))
    send(response, 200, { items, total: items.length })
  } else if (request.method === "POST" && parts[0] === "-" && parts[1] === "stage" && ["approve", "reject"].includes(parts[3])) {
    const stage = staged.get(parts[2])
    if (!stage) return send(response, 404, { error: `No staged package ${parts[2]}` })
    const verified = demandOtp(request, response)
    if (verified === false) return send(response, 401, { error: "One-time password already used" })
    if (verified === undefined) return
    staged.delete(parts[2])
    if (parts[3] === "reject") return send(response, 200, { ok: true })
    // Publish with the approver's own token: the upload never needed one.
    const status = await forward(request, { writeHead: () => {}, end: () => {} }, `/${encodeURIComponent(stage.name)}`, "PUT",
      JSON.stringify(stage.manifest))
    send(response, status < 300 ? 200 : status, { ok: status < 300 })
  } else {
    await forward(request, response)
  }
}

createServer((request, response) => handle(request, response).catch((error) => {
  console.error(request.method, request.url, error)
  if (!response.headersSent) send(response, 502, { error: String(error) })
})).listen(Number(port), () => console.log(`npm stage routes on ${origin}, forwarding to ${upstream}`))
