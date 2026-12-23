/** Pushes a built image to the registry itself, as the image build's push step: `docker push` packs each layer with gzip, which
 * took 43.5 s for 1.1 GB where zstd took 5.9 s (one run on a host's Container), and has no setting for it.
 *
 * It runs after everything of the build is gone. The login it sends is a placeholder: the host puts the real one on the
 * request, outside this machine (host-secrets.ts). It runs nothing of the image: Docker gives it the layers as one archive. */
const pushScript = String.raw`
import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { createReadStream, createWriteStream, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Readable, Transform } from "node:stream"
import { pipeline } from "node:stream/promises"
import { constants, createZstdCompress } from "node:zlib"

const [image, tag] = process.argv.slice(2), { EFFECT_CI_REGISTRY_REPOSITORY: target, EFFECT_CI_REGISTRY_USER: user, EFFECT_CI_REGISTRY_PASSWORD: password } = process.env
const host = target.slice(0, target.indexOf("/")), origin = (/^(localhost|127\.0\.0\.1)(:|$)/.test(host) ? "http://" : "https://") + host
const repository = origin + "/v2/" + target.slice(host.length + 1) + "/"
const digestOf = bytes => "sha256:" + createHash("sha256").update(bytes).digest("hex")
const folder = mkdtempSync(join(tmpdir(), "push-")), started = Date.now()

const ask = async (what, url, init = {}) => {
  const response = await fetch(url, { redirect: "manual", duplex: "half", ...init, headers: { ...init.headers,
    ...(new URL(url).origin === origin ? { authorization: "Basic " + Buffer.from(user + ":" + password).toString("base64") } : {}) } })
  // Its body may say something about the login.
  if (!response.ok && !(init.method === "HEAD" && response.status === 404)) throw Object.assign(Error(what + ": the registry answered " + response.status), { final: response.status < 500 && response.status !== 429 })
  return response
}
const upload = async (blob, body) => {
  for (let attempt = 1; ; attempt++) try {
    if ((await ask("asking for a layer", repository + "blobs/" + blob.digest, { method: "HEAD" })).ok) return "had"
    const at = await ask("starting an upload", repository + "blobs/uploads/", { method: "POST", headers: { "content-length": "0" } })
    const sent = await ask("uploading", new URL(at.headers.get("location"), origin), { method: "PATCH", body: body(),
      headers: { "content-type": "application/octet-stream", "content-length": String(blob.size) } })
    const end = new URL(sent.headers.get("location"), origin)
    end.searchParams.set("digest", blob.digest)
    await ask("ending an upload", end, { method: "PUT", headers: { "content-length": "0" } })
    return "sent"
  } catch (error) {
    if (error.final || attempt === 5) throw error
    await new Promise(resolve => setTimeout(resolve, 500 * 2 ** attempt))
  }
}

/** One layer, packed into a file: its digest is known before the registry is asked for it, and an upload can be tried again. */
let files = 0, unpacked = 0
const uploads = []
const pack = (start, rest) => {
  const file = join(folder, String(files++)), hash = createHash("sha256")
  // A Docker that keeps its images in containerd hands its layers over packed: they go as they are.
  const packing = start.readUInt16BE(0) === 0x1f8b ? "gzip" : start.readUInt32LE(0) === 0xfd2fb528 ? "zstd" : undefined
  let size = 0
  const packed = pipeline(async function* () { yield start; yield* rest }, ...(packing ? [] : [createZstdCompress({ params: { [constants.ZSTD_c_compressionLevel]: 3 } })]),
    new Transform({ transform(chunk, _, done) { hash.update(chunk); size += chunk.length; done(null, chunk) } }), createWriteStream(file))
    .then(() => ({ mediaType: "application/vnd.oci.image.layer.v1.tar+" + (packing ?? "zstd"), digest: "sha256:" + hash.digest("hex"), size }))
  const sent = packed.then(layer => upload(layer, () => Readable.toWeb(createReadStream(file))))
  // Thrown below, once the archive is read.
  sent.catch(() => {})
  uploads.push(sent)
  return packed
}

/** The archive Docker writes: small files are kept, and a layer is packed while it is read. */
const read = async archive => {
  const small = new Map(), layers = new Map(), chunks = archive[Symbol.asyncIterator]()
  let held = Buffer.alloc(0)
  const some = async most => {
    if (!held.length) { const next = await chunks.next(); if (next.done) throw Error("docker save ended early"); held = next.value }
    const part = held.subarray(0, most)
    held = held.subarray(part.length)
    return part
  }
  const exactly = async size => { const parts = []; for (let left = size; left;) { const part = await some(left); parts.push(part); left -= part.length } return Buffer.concat(parts) }
  for (;;) {
    const header = await exactly(512)
    if (header.every(byte => byte === 0)) break
    const text = (from, to) => { const field = header.subarray(from, to), end = field.indexOf(0); return field.subarray(0, end < 0 ? undefined : end).toString() }
    const name = text(0, 100), type = text(156, 157)
    // Above 8 GB a size is binary.
    const size = header[124] & 0x80 ? Number(BigInt("0x" + header.subarray(125, 136).toString("hex"))) : parseInt(text(124, 136).trim() || "0", 8)
    if (size <= 1_048_576 || (type !== "0" && type !== "")) { const bytes = await exactly(size); if (type === "0" || type === "") small.set(name, bytes) }
    else {
      unpacked += size
      layers.set(name, await pack(await exactly(4), (async function* () { for (let left = size - 4; left;) { const part = await some(left); left -= part.length; yield part } })()))
    }
    await exactly((512 - size % 512) % 512)
  }
  while (!(await chunks.next()).done);
  return { small, layers }
}

let failed = false
try {
  const docker = spawn("docker", ["save", image], { stdio: ["ignore", "pipe", "inherit"] })
  const ended = new Promise((resolve, reject) => { docker.on("error", reject); docker.on("close", resolve) })
  ended.catch(() => {})
  const { small, layers } = await read(docker.stdout).catch(async error => { docker.kill(); await ended; throw error })
  if (await ended !== 0) throw Error("docker save failed")
  const saved = Date.now(), [described] = JSON.parse(small.get("manifest.json"))
  for (const name of described.Layers) if (!layers.has(name)) {
    if (!small.has(name)) throw Error("docker save left out a layer")
    unpacked += small.get(name).length
    layers.set(name, await pack(small.get(name), []))
  }
  const config = small.get(described.Config), configured = { mediaType: "application/vnd.oci.image.config.v1+json", digest: digestOf(config), size: config.length }
  await upload(configured, () => config)
  const had = (await Promise.all(uploads)).filter(how => how === "had").length
  const manifest = Buffer.from(JSON.stringify({ schemaVersion: 2, mediaType: "application/vnd.oci.image.manifest.v1+json", config: configured, layers: described.Layers.map(name => layers.get(name)) }))
  await ask("writing the image's manifest", repository + "manifests/" + tag, { method: "PUT", headers: { "content-type": "application/vnd.oci.image.manifest.v1+json" }, body: manifest })
  const MB = bytes => Math.round(bytes / 1e6), seconds = ms => (ms / 1000).toFixed(1) + " s"
  console.log("pushed " + MB([...layers.values()].reduce((sum, { size }) => sum + size, 0)) + " MB (" + MB(unpacked) + " MB unpacked) in " + layers.size + " layers" + (had ? ", " + had + " already there" : "") +
    ": read and packed in " + seconds(saved - started) + ", " + seconds(Date.now() - started) + " in all\n" + digestOf(manifest))
} catch (error) {
  console.error("Could not push the image: " + error.message + (error.cause?.code ? " (" + error.cause.code + ")" : ""))
  failed = true
} finally { rmSync(folder, { recursive: true, force: true }) }
// Without waiting for uploads under way.
if (failed) process.exit(1)
`

/** The push step's command. Not from the checkout: nothing there may change how it runs. */
export const pushCommand = (image: string, tag: string) =>
  `cd / && node --input-type=module - effect-ci/${image} ${tag} <<'PUSH_IMAGE'${pushScript}PUSH_IMAGE\n`
