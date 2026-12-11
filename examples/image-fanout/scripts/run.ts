#!/usr/bin/env node
// Runs the example's checks for one commit of this repository on your runner Worker
// (alchemy.run.ts), in the project's CI image:
//
//   node scripts/run.ts <commit-sha> [--shape image|snapshot]
//
// 1. Names the image as CI.image does: a hash of project/Dockerfile and the files it
//    copies (pnpm-lock.yaml, pnpm-workspace.yaml), read from that commit.
// 2. Reuses the image when the registry has it; otherwise builds it in a run (the
//    host's docker build + push), and prepares it.
// 3. Runs the checks in it and prints what each check's Container did.
//
// The commit must be on GitHub (the runner checks it out from there). Uses the `cf`
// login and refuses any account but the personal one.
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { parseArgs } from "node:util"
import { dockerfileImageName } from "@effect-ci/ci/internal"
import { cloudflareLogin } from "../../../apps/effect-ci/cloudflare-login.ts"
import { prepareImage, pushedImage, registry, registryCredential } from "../../../apps/effect-ci/src/host-images.ts"

const here = path.dirname(path.dirname(new URL(import.meta.url).pathname))
const repository = "https://github.com/ericclemmons/effect-ci.git"
const workerName = process.env.IMAGE_FANOUT_WORKER ?? "effect-ci-image-fanout"
const personalSubdomain = "ericclemmons"
const project = "examples/image-fanout/project"

const { positionals, values } = parseArgs({ allowPositionals: true, options: { shape: { type: "string", default: "image" } } })
const revision = positionals[0] ?? ""
if (!/^[a-f0-9]{40}$/.test(revision)) throw Error("Usage: node scripts/run.ts <full commit sha> [--shape image|snapshot]")
const shape = values.shape as "image" | "snapshot"

let login = await cloudflareLogin()
const cf = async <T = any>(method: string, route: string, body?: unknown): Promise<T> => {
  for (let attempt = 1; ; attempt++) {
    const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${login.accountId}${route}`, {
      method, headers: { authorization: `Bearer ${login.token}`, "content-type": "application/json" },
      ...(body ? { body: JSON.stringify(body) } : {}),
    }).catch(error => ({ error }) as const)
    const json = "error" in response ? undefined : await response.json() as { success: boolean; result: T; errors: unknown }
    if (json?.success) return json.result
    if (attempt >= 4) throw Error(`Cloudflare API ${method} ${route}: ${JSON.stringify(json?.errors ?? String((response as { error: unknown }).error))}`)
    // `cf` OAuth tokens expire within the hour.
    login = await cloudflareLogin()
    await new Promise(resolve => setTimeout(resolve, 3000))
  }
}
const subdomain = (await cf<{ subdomain: string }>("GET", "/workers/subdomain")).subdomain
if (subdomain !== personalSubdomain) throw Error(`Refusing account ${login.accountId} (*.${subdomain}.workers.dev): run on *.${personalSubdomain}`)
const workerUrl = `https://${workerName}.${subdomain}.workers.dev`

interface Step { readonly name: string; readonly start: string; readonly end: string | null; readonly success?: boolean; readonly output?: unknown; readonly error?: unknown }
interface Instance { readonly status: string; readonly start: string; readonly end: string | null; readonly steps: ReadonlyArray<Step>; readonly error?: unknown }

async function run(params: Record<string, unknown>): Promise<{ id: string; instance: Instance }> {
  const { id } = await cf<{ id: string }>("POST", `/workflows/${workerName}/instances`, { params })
  console.log(`  instance ${id}`)
  for (;;) {
    await new Promise(resolve => setTimeout(resolve, 5000))
    const instance = await cf<Instance>("GET", `/workflows/${workerName}/instances/${id}`)
    if (["complete", "errored", "terminated"].includes(instance.status)) {
      if (instance.status !== "complete") throw Error(`${id} ${instance.status}: ${JSON.stringify(instance.error ?? instance.steps.filter(step => step.success === false).map(step => [step.name, step.error]))}`)
      return { id, instance }
    }
  }
}

// ── 1. The image's name, from the commit's own files ────────────────────────────
const checkout = fs.mkdtempSync(path.join(os.tmpdir(), "image-fanout-"))
execFileSync("sh", ["-c", `git archive ${revision} ${project} | tar -x -C '${checkout}'`], { cwd: here })
const image = dockerfileImageName(path.join(checkout, project, "Dockerfile"))
fs.rmSync(checkout, { recursive: true, force: true })
console.log(`${revision.slice(0, 8)}: project/Dockerfile + the files it copies → ${image}`)

// ── 2. Reuse it, or build it in a run ───────────────────────────────────────────
const target = registry(login.accountId, workerName)
const ref = await (async () => {
  try {
    const known = await pushedImage(target, image, await registryCredential(target, login.token, ["pull"]))
    console.log(`  ${image}: reused, already in the registry`)
    return known
  } catch { /* not built yet */ }
  console.log(`  ${image}: not in the registry, building it in a run`)
  const started = Date.now()
  const credential = await registryCredential(target, login.token, ["push", "pull"])
  await run({ mode: "image", repository, revision, image,
    registry: { repository: `${target.host}/${target.repository}`, username: credential.username, password: credential.password } })
  const pushed = await prepareImage(target, await pushedImage(target, image, await registryCredential(target, login.token, ["pull"])), login.token)
  console.log(`  ${image}: built, pushed and prepared in ${Math.round((Date.now() - started) / 1000)}s`)
  return pushed
})()

// ── 3. The checks, in that image ────────────────────────────────────────────────
console.log(`  checks (${shape})`)
const { id, instance } = await run({ mode: "run", repository, revision, imageRef: ref, shape })
const events = await (await fetch(`${workerUrl}/events/${id}`)).json() as Record<string, Array<{ operation: string; start: number; ms: number }>>
const seconds = (ms: number) => `${(ms / 1000).toFixed(1)}s`
const total = Date.parse(instance.end!) - Date.parse(instance.start)
console.log(`  ${id}: ${instance.status} in ${seconds(total)}`)
for (const step of instance.steps.filter(step => step.name.startsWith("action:")))
  console.log(`    ${step.name.slice(7).padEnd(14)} ${seconds(Date.parse(step.end!) - Date.parse(step.start)).padStart(7)}`)
for (const [container, list] of Object.entries(events)) {
  console.log(`    Container ${container}`)
  for (const event of list) console.log(`      ${seconds(event.ms).padStart(7)}  ${event.operation}`)
}
const results = path.join(here, "results")
fs.mkdirSync(results, { recursive: true })
fs.writeFileSync(path.join(results, `${revision.slice(0, 8)}-${shape}-${id.slice(0, 8)}.json`), JSON.stringify({
  revision, image, shape, instance: id, totalMs: total,
  actions: instance.steps.filter(step => step.name.startsWith("action:")).map(step => ({ name: step.name.slice(7), ms: Date.parse(step.end!) - Date.parse(step.start) })),
  containers: events,
}, null, 1) + "\n")
