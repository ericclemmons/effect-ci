#!/usr/bin/env node

// A global install defers to the project's own effect-ci before anything loads.
import { deferToLocalCli } from "./local-cli.ts"
import "./sdk-loader.ts"

// Git's credential helper (installed by `ci login`): answer this CLI's own
// protocol before deferring to a project's effect-ci, which may predate it.
if (process.argv[2] === "git-credential") {
  const { runGitCredential } = await import("./git-credential.ts")
  let input = ""
  for await (const chunk of process.stdin) input += chunk
  process.stdout.write(await runGitCredential(process.argv[3], input))
  process.exit(0)
}

const local = deferToLocalCli()
if ("exitCode" in local) process.exit(local.exitCode)

// EFFECT_CI_TRACE=1: every host request's timing on stderr, with the host's
// own Server-Timing breakdown, so a slow push can be explained step by step.
if (process.env.EFFECT_CI_TRACE) {
  const original = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    const started = performance.now()
    const url = new URL(input instanceof Request ? input.url : String(input))
    const response = await original(input, init)
    const ms = (value: number) => `${Math.round(value)}ms`
    console.error(`[trace] at ${ms(started)} ${init?.method ?? "GET"} ${url.pathname}${url.search} → ${response.status} in ${ms(performance.now() - started)}` +
      (response.headers.get("server-timing") ? ` (host: ${response.headers.get("server-timing")})` : ""))
    if (!response.body) return response
    let bytes = 0, chunks = 0
    const body = response.body.pipeThrough(new TransformStream({
      transform(chunk, controller) {
        bytes += chunk.byteLength
        if (++chunks === 1 || chunks % 20 === 0) console.error(`[trace]   ${url.pathname} chunk ${chunks} at ${ms(performance.now())}`)
        controller.enqueue(chunk)
      },
      flush() { console.error(`[trace]   ${url.pathname} body done at ${ms(performance.now())}, ${bytes} bytes, ${ms(performance.now() - started)} total`) },
    }))
    return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers })
  }
}

// On an Effect CI host, the host writes the evidence of receipts it signed and
// verified, and names the file here. Read it before any project module loads, then
// remove it. Never set this yourself: it vouches for the evidence it lists.
if (process.env.EFFECT_CI_TRUSTED_EVIDENCE) {
  const { loadTrustedEvidence } = await import("./check-evidence.ts")
  loadTrustedEvidence(process.env.EFFECT_CI_TRUSTED_EVIDENCE)
  delete process.env.EFFECT_CI_TRUSTED_EVIDENCE
}
// The prerequisites that already passed in this run, on this commit, from the host that starts this
// process: in its environment, not a file, so nothing that ran in the checkout before can write it.
if (process.env.EFFECT_CI_PASSED_STEPS) {
  const { loadPassedSteps } = await import("./check-evidence.ts")
  if (process.env.EFFECT_CI_HOST_WORKSPACE === "1") loadPassedSteps(process.env.EFFECT_CI_PASSED_STEPS)
  delete process.env.EFFECT_CI_PASSED_STEPS
}
// Where the host collects the evidence of this run's own passing checks.
if (process.env.EFFECT_CI_HOST_EVIDENCE) {
  const { recordHostEvidence } = await import("./check-evidence.ts")
  recordHostEvidence(process.env.EFFECT_CI_HOST_EVIDENCE)
  delete process.env.EFFECT_CI_HOST_EVIDENCE
}

const { runCli } = await import("./index.ts")

await runCli(local.args)
