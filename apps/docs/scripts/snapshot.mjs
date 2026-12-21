import { mkdir, readFile, writeFile } from "node:fs/promises"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { complete, forward, github, loadReadiness, readSnapshot, snapshotPath, validateSnapshot } from "../src/readiness.mjs"

// Published docs only move forward: a run for an older commit keeps a newer published snapshot.
// main moving on (release commits, other merges) doesn't supersede a commit until its docs publish.
async function superseded(sha) {
  let published
  try {
    const response = await fetch("https://effect-ci-docs.ericclemmons.workers.dev/readiness.json", { redirect: "error", signal: AbortSignal.timeout(15_000) })
    published = response.ok ? (await response.json())?.sha : undefined
  } catch {
    return false
  }
  if (!/^[a-f0-9]{40}$/.test(published ?? "") || published === sha) return false
  return (await github(`compare/${sha}...${published}`)).status === "ahead"
}

// The last check before a deploy. It fails closed: when the published commit can't be read or
// isn't an ancestor of this one, the published docs stay.
async function verifyForward(sha) {
  const response = await fetch(`https://effect-ci-docs.ericclemmons.workers.dev/readiness.json?for=${sha}`, { redirect: "error", cache: "no-store", signal: AbortSignal.timeout(15_000) })
  if (!response.ok) throw new Error(`Can't read the published commit (${response.status}); preserving the published docs`)
  const published = (await response.json())?.sha
  if (!/^[a-f0-9]{40}$/.test(published ?? "")) throw new Error("The published docs name no commit; preserving them")
  const status = published === sha ? "identical" : (await github(`compare/${published}...${sha}`)).status
  if (!forward(status)) throw new Error(`Published docs ${published.slice(0, 7)} are not older than ${sha.slice(0, 7)} (${status}); preserving them`)
}

async function collect() {
  if (process.argv.includes("--verify-current")) {
    await verifyForward((await loadReadiness()).sha)
    return
  }
  const sha = process.env.DOCS_READINESS_SHA
  let snapshot
  if (process.argv.includes("--wait")) {
    if (!/^[a-f0-9]{40}$/.test(sha ?? "")) throw new Error("DOCS_READINESS_SHA is required when waiting")
    const deadline = Date.now() + 30 * 60_000
    for (;;) {
      if (await superseded(sha)) {
        console.log("Newer docs are published; preserving them")
        if (process.env.GITHUB_OUTPUT) await writeFile(process.env.GITHUB_OUTPUT, "ready=false\n", { flag: "a" })
        return
      }
      snapshot = await readSnapshot(sha)
      if (complete(snapshot)) break
      if (Date.now() >= deadline) throw new Error("Checks did not complete within 30 minutes; preserving the published docs")
      console.log(`Waiting for ${snapshot.check_runs.filter(check => check.status !== "completed").length} checks on ${sha.slice(0, 7)}`)
      await new Promise(resolve => setTimeout(resolve, 30_000))
    }
  } else if (process.env.DOCS_READINESS_SNAPSHOT) {
    snapshot = JSON.parse(await readFile(resolve(fileURLToPath(new URL("..", import.meta.url)), process.env.DOCS_READINESS_SNAPSHOT), "utf8"))
  } else if (sha) {
    snapshot = await readSnapshot(sha)
  } else {
    // Local and PR builds reuse the last published snapshot without GitHub credentials.
    const response = await fetch("https://effect-ci-docs.ericclemmons.workers.dev/readiness.json", { redirect: "error", signal: AbortSignal.timeout(15_000) })
    if (!response.ok) throw new Error(`Published readiness snapshot unavailable (${response.status})`)
    snapshot = await response.json()
  }
  validateSnapshot(snapshot)
  if (sha && snapshot.sha !== sha) throw new Error("Snapshot does not match DOCS_READINESS_SHA")
  await mkdir(dirname(fileURLToPath(snapshotPath)), { recursive: true })
  await writeFile(snapshotPath, JSON.stringify(snapshot))
  if (process.env.GITHUB_OUTPUT) await writeFile(process.env.GITHUB_OUTPUT, "ready=true\n", { flag: "a" })
  console.log(`Readiness: ${snapshot.check_runs.length} completed checks for ${snapshot.sha}`)
}

await collect()
