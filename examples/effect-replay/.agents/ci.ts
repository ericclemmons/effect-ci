import * as CI from "@effect-ci/ci"
import * as Effect from "effect/Effect"

/** One GitHub job (or matrix entry) of Effect-TS/effect's `.github/workflows/check.yml`.
 * `name` is GitHub's job name, so results line up job by job. */
export interface Job {
  readonly name: string
  /** The job's `run:` steps, verbatim, in order. */
  readonly steps: ReadonlyArray<string>
  readonly env?: Readonly<Record<string, string>>
  /** `node-version` given to .github/actions/setup; the default is 26.12.1. */
  readonly node?: "24" | "minimum"
  /** `defaults.run.working-directory`. */
  readonly directory?: string
}

// .github/actions/setup with `rust: true` runs this in packages/tools/dprint.
const rust = "(cd packages/tools/dprint && rustup toolchain install)"
// Not in check.yml: ubuntu-latest has 16 GB, so Node's default heap limit there is 4 GB; on
// standard-4 (12 GiB) it is 2 GB, and `pnpm jsdocs --check` runs out. Same heap as GitHub's runner.
const ubuntuLatest = { NODE_OPTIONS: "--max-old-space-size=4096" }
const types = { GOMEMLIMIT: "4GiB", TSTYCHE_FETCH_TIMEOUT: "120" }
const tests = { EFFECT_INTEGRATION_TESTS: "1", EFFECT_MSSQL_INTEGRATION_TESTS: "0", TESTCONTAINERS_RYUK_DISABLED: "true" }
// Not in check.yml's form: the test images are baked into the toolchain image as `docker load`
// archives, and each test job's Container loads them when it starts (see src/worker.ts), during
// its checkout and install. This step, check.yml's pre-pull, waits for that load.
const imagesLoaded = "/tmp/replay-images"
const prePull = [
  `for i in $(seq 1 3000); do grep -q '^loaded ' ${imagesLoaded} 2>/dev/null && break; sleep 0.1; done`,
  `grep -q '^loaded 0 ' ${imagesLoaded} || { echo 'Test images did not load:'; cat ${imagesLoaded} ${imagesLoaded}.log; sudo tail -30 /var/log/dockerd.log; exit 1; }`,
].join("\n")
/** The test jobs: their Containers start dockerd and load the test images. */
export const usesDocker = (job: Pick<Job, "steps">) => job.steps[0] === prePull
const pgLifecycle = { PG_LIFECYCLE_DIAGNOSTICS: "1", PG_LIFECYCLE_LOG: "/tmp/pg-lifecycle/lifecycle.log" }
const test = (runtime: string, command: string, options: { env?: Record<string, string>; node?: "24" } = {}): Job =>
  ({ name: `Test (${runtime})`, steps: [prePull, command], env: { ...tests, ...options.env }, ...(options.node ? { node: options.node } : {}) })

/** Every job that runs on a push to main, plus Build (pull requests only on GitHub).
 * Bundle is left out: it needs the pull request's base commit. */
export const jobs: ReadonlyArray<Job> = [
  { name: "Static", env: ubuntuLatest, steps: ["pnpm lint", "pnpm jsdocs --check", "pnpm circular", "pnpm ai-docgen",
    'if [ -n "$(git status --short)" ]; then\n  git status --short\n  echo "Run \'pnpm ai-docgen\' and commit generated changes."\n  exit 1\nfi'] },
  { name: "Types (Check)", steps: ["pnpm check-tsc --builders 1 --checkers 2"], env: types },
  { name: "Types (Deno)", steps: ["deno check ."], env: types },
  { name: "Types (Tests TS 5.9)", steps: ["pnpm test-types --target 5.9"], env: types },
  { name: "Types (Tests TS 6.0)", steps: ["pnpm test-types --target 6.0"], env: types },
  { name: "Types (Alchemy)", steps: ["pnpm exec tsc -b packages/platform/cloudflare/tsconfig.alchemy.json --builders 1 --checkers 2"], env: types },
  { name: "Build", env: ubuntuLatest, steps: [rust, `sed -i 's/"stripInternal": false/"stripInternal": true/' tsconfig.base.json`, "pnpm build", "pnpm check-dist-types"] },
  { name: "dprint plugin", env: ubuntuLatest, directory: "packages/tools/dprint", steps: ["rustup toolchain install", "cargo fmt --check", "pnpm test", "pnpm build", "pnpm test-cli"] },
  test("Node", "EFFECT_UI_TESTS=0 pnpm test --max-concurrency=10"),
  test("Node 24 (platform-node)", "pnpm vitest run --project @effect/platform-node --max-concurrency=10", { node: "24" }),
  ...["queued", "first", "last", "1"].map(flush => test(`Node (effect/ui, flush ${flush})`, "pnpm test-ui", { env: { EFFECT_UI_TEST_FLUSH: flush } })),
  test("Deno", "mkdir -p /tmp/pg-lifecycle\nEFFECT_UI_TESTS=0 deno task test --max-concurrency=10 2>&1 | tee /tmp/pg-lifecycle/tests.log", { env: pgLifecycle }),
  test("Deno (effect/ui)", "deno task test --project effect --project effect-isolated test/ui/ --max-concurrency=10"),
  test("Bun", "mkdir -p /tmp/pg-lifecycle\nEFFECT_UI_TESTS=0 bun run --bun vitest run --max-concurrency=10 2>&1 | tee /tmp/pg-lifecycle/tests.log", { env: pgLifecycle }),
  test("Bun (effect/ui)", "bun run --bun vitest run --project effect --project effect-isolated test/ui/ --max-concurrency=10"),
  { name: "Test (Node 22.19.0 minimum)", node: "minimum", steps: ["pnpm vitest run --project @effect/platform-node --max-concurrency=10"] },
  { name: "Test (Documentation)", steps: ["pnpm doctest"] },
  { name: "Test (Browser)", env: ubuntuLatest, steps: ["pnpm exec playwright install --with-deps chromium", "pnpm check-browser"] },
]

/** Not GitHub jobs: run only when named in `--jobs`. Print the machine and what the job's install produced. */
const diagnostics = [
  "set +e",
  "echo '## machine'; nproc; grep -m1 'model name' /proc/cpuinfo; free -m; uname -r",
  "echo '## mounts'; df -hT / /opt/pnpm-store /var/lib/docker; mount | grep -E ' / | /var/lib/docker'",
  "echo '## images'; cat /tmp/replay-images /tmp/replay-images.log 2>&1; docker images 2>&1 | head -10",
  "echo '## sizes'; cd /workspace/repository; sudo du -xsh .git node_modules /opt/pnpm-store /opt/test-images /home/runner/.cache/* 2>&1",
  "echo '## pnpm'; pnpm config get store-dir; env | grep -i -E 'pnpm|npm_config' ; ls /opt/pnpm-store",
].join("\n")
export const diagnosticJobs: ReadonlyArray<Job> = ["Diagnostics", "Diagnostics (Docker)"].map(name => ({ name, env: { REPLAY_SHOW_LOG: "1" },
  steps: name === "Diagnostics" ? [diagnostics] : [prePull, diagnostics] }))
export const allJobs: ReadonlyArray<Job> = [...jobs, ...diagnosticJobs]

const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`

/** .github/actions/setup's last step, against the image's prebaked store: linking only.
 * The checkout belongs to root; jobs run as `runner`. */
const store = "/opt/pnpm-store"
export const installSteps: ReadonlyArray<[string, string]> = [
  ["s:chown", "sudo chown -R runner:runner /workspace/repository"],
  ["s:install", `export pnpm_config_store_dir=${store} npm_config_store_dir=${store}\npnpm install --offline --frozen-lockfile`],
]

/** The job as one script for `.cloudflare/ci/run.sh`: its env, Node and steps, each step timed.
 * Setup steps (labelled `s:…`) run first, before the job's own env. */
export const script = (job: Pick<Job, "steps" | "env" | "node" | "directory">, setup: ReadonlyArray<[string, string]> = []) => [
  "set -eo pipefail",
  ...setup.flatMap(([label, step]) => [`__replay_step ${label}`, step]),
  ...Object.entries(job.env ?? {}).map(([name, value]) => `export ${name}=${quote(value)}`),
  ...(job.node ? [`export PATH=/opt/node-${job.node}/bin:$PATH`] : []),
  ...(job.directory ? [`cd ${job.directory}`] : []),
  ...job.steps.flatMap((step, index) => [`__replay_step ${index}`, step]),
  "__replay_step end",
].join("\n")

/** `run.sh` reads the script from a quoted here-document: nothing in it expands early. */
export const command = (job: Pick<Job, "steps" | "env" | "node" | "directory">, setup: ReadonlyArray<[string, string]> = []) =>
  `bash .cloudflare/ci/run.sh <<'REPLAY_SCRIPT'\n${script(job, setup)}\nREPLAY_SCRIPT`

/** Native step timeouts: the default (10 minutes) is shorter than Effect's slowest jobs.
 * Each job runs as GitHub's `runner`, with sudo (`chown`, the Docker daemon's log), as on
 * ubuntu-latest: on a host it needs `sudo: true`, outside the per-step isolation. */
const options = { timeout: "40 minutes", sudo: true } as const

/** One GitHub job as its own workflow, run in its own Container started from the
 * lockfile's image: a shallow checkout, `pnpm install --offline`, then the job. No
 * snapshot: the check continues in the checkout's live Container. */
export const jobWorkflow = (job: Job) => {
  const checkout = CI.step("checkout", function* () {
    const source = yield* CI.Source
    return yield* source.checkout()
  })
  return CI.workflow(job.name, function* () {
    yield* CI.step(job.name, function* () {
      const workspace = yield* checkout
      return yield* Effect.asVoid(workspace.exec(command(job, installSteps)))
    }, options)
  })
}

/** The jobs a run replays: every GitHub job, or the named ones (diagnostics included). */
export const selectJobs = (only?: ReadonlyArray<string>): ReadonlyArray<Job> => {
  if (!only?.length) return jobs
  const unknown = only.filter(name => !allJobs.some(job => job.name === name))
  if (unknown.length) throw Error(`Unknown jobs: ${unknown.join(", ")}`)
  return allJobs.filter(job => only.includes(job.name))
}

/** `effect-ci plan`: check.yml as one workflow, a check per GitHub job. The bench Worker
 * (src/worker.ts) doesn't run this; it starts `jobWorkflow` per job, each in its own Container. */
export default CI.workflow("effect check.yml", function* () {
  for (const job of jobs) {
    yield* CI.step(job.name, function* () {
      const workspace = yield* (yield* CI.Source).checkout()
      return yield* Effect.asVoid(workspace.exec(command(job, installSteps)))
    }, options)
  }
})
