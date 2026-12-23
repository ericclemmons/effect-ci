// The CLI itself. effect-ci.ts loads it once the Node.js version is known to be new enough.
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
// Where the host collects the evidence of this run's own passing checks.
if (process.env.EFFECT_CI_HOST_EVIDENCE) {
  const [{ recordHostEvidence }, { cannotStart, traceBinary }] = await Promise.all([import("./check-evidence.ts"), import("@effect-ci/ci/trace")])
  // Where the tracer can't start, nothing that passes may be reused, so the host gets nothing to sign.
  if (!cannotStart(traceBinary())) recordHostEvidence(process.env.EFFECT_CI_HOST_EVIDENCE)
  delete process.env.EFFECT_CI_HOST_EVIDENCE
}
// Where the host reads which plain variables this run's steps read, so it reuses the pass only for a run it
// gives the same. Names only.
if (process.env.EFFECT_CI_HOST_VARIABLES) {
  const path = process.env.EFFECT_CI_HOST_VARIABLES
  delete process.env.EFFECT_CI_HOST_VARIABLES
  const { readVariables } = await import("@effect-ci/ci/internal")
  const { writeFileSync } = await import("node:fs")
  process.on("exit", () => {
    // Without it the host reuses nothing.
    try { writeFileSync(path, JSON.stringify([...readVariables])) } catch { /* */ }
  })
}

// What the run's questions answered already (`CI.always` steps, by id): they return it here. Never set this yourself.
if (process.env.EFFECT_CI_ANSWERS) {
  const [{ givenAnswer }, { readFileSync }] = await Promise.all([import("@effect-ci/ci/internal"), import("node:fs")])
  for (const [id, value] of Object.entries(JSON.parse(readFileSync(process.env.EFFECT_CI_ANSWERS, "utf8")) as Record<string, string>)) givenAnswer.set(id, JSON.parse(value))
  delete process.env.EFFECT_CI_ANSWERS
}
// Where the host reads what the one question this run asks was answered.
if (process.env.EFFECT_CI_ANSWER) {
  const path = process.env.EFFECT_CI_ANSWER
  delete process.env.EFFECT_CI_ANSWER
  const [{ foundAnswers }, { writeFileSync }] = await Promise.all([import("@effect-ci/ci/internal"), import("node:fs")])
  process.on("exit", () => {
    // Without it the checks that use the step run every time.
    try { writeFileSync(path, JSON.stringify(foundAnswers.size === 1 ? [...foundAnswers.values()][0] : { no: "gave no answer" })) } catch { /* */ }
  })
}

// Where the host reads what ran in here and when, for `ci profile`.
const callsFile = process.env.EFFECT_CI_CALLS
delete process.env.EFFECT_CI_CALLS
if (callsFile) {
  const [{ recordCalls }, { appendFileSync }] = await Promise.all([import("@effect-ci/ci/internal"), import("node:fs")])
  recordCalls(line => { try { appendFileSync(callsFile, line) } catch { /* Only for people. */ } })
}

const { runCli } = await import("./index.ts")
if (callsFile) (await import("@effect-ci/ci/internal")).recordCall("node: load ci", performance.timeOrigin)

await runCli(local.args)
