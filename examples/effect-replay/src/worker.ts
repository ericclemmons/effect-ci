import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers"
import { NonRetryableError } from "cloudflare:workflows"
import * as CI from "@effect-ci/ci"
import * as Cloudflare from "@effect-ci/cloudflare"
import * as Effect from "effect/Effect"
import { jobWorkflow, selectJobs, usesDocker } from "../.cloudflare/ci/workflow.ts"

export { GitCheckoutOutbound } from "@effect-ci/cloudflare"

/** The runner's container. It keeps each job's full result line and failure tail in KV
 * (the Workflows API shows only a step output's first kilobyte), and logs why a
 * command's result was lost (the runner redacts the cause). */
export class WorkspaceContainer extends Cloudflare.WorkspaceContainer {
  override async execute(...args: Parameters<Cloudflare.WorkspaceContainer["execute"]>) {
    let result: Awaited<ReturnType<Cloudflare.WorkspaceContainer["execute"]>>
    try { result = await super.execute(...args) } catch (error) {
      console.error("[replay] execute failed", args[2], String(error), (error as Error)?.stack?.slice(0, 1500),
        "running:", this.ctx.container?.running)
      throw error
    }
    if (result.stdout.includes("REPLAY_RESULT")) {
      // Containers are named after the Workflow instance (`<instance>` or `<instance>:step=<id>`).
      const instance = (this.ctx.id.name ?? "unknown").split(":")[0]
      await (this.env as unknown as { REPLAY_LOGS: KVNamespace }).REPLAY_LOGS
        .put(`${instance}/${args[2]}`, result.stdout.slice(-16_000), { expirationTtl: 90 * 86_400, metadata: { container: this.ctx.id.name ?? this.ctx.id.toString() } })
        .catch(error => console.error("[replay] log write failed", String(error)))
    }
    return result
  }
}

interface Environment {
  readonly ARTIFACTS: Artifacts
  /** The Artifacts repository the driver pushes replayed commits to. */
  readonly REPLAY_REPOSITORY: string
}

export interface ReplayParameters {
  /** `image`: build the toolchain image from the commit's `.cloudflare/ci/Dockerfile` and push it.
   * `replay`: run Effect's checks in the built image. */
  readonly mode: "image" | "replay"
  /** The overlay commit in the Artifacts repository. */
  readonly revision: string
  /** replay: the prepared, digest-pinned image (`registry.cloudflare.com/<account>/…@sha256:…`). */
  readonly imageRef?: string
  /** replay: run only these jobs (GitHub job names). */
  readonly jobs?: ReadonlyArray<string>
  /** image: the tag (`image-<hash>`: CI.image's name for the Dockerfile and the files it COPYs) and a short-lived registry push login. */
  readonly image?: string
  readonly registry?: { readonly repository: string; readonly username: string; readonly password: string }
}

/** Debian's dockerd, started with the Container. */
const startDockerd = "[ -x /usr/sbin/dockerd ] || exit 0; docker info >/dev/null 2>&1 && exit 0; " +
  "rm -f /var/run/docker.pid /var/run/docker.sock /var/run/docker/containerd/containerd.pid; " +
  "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin setsid /usr/sbin/dockerd >/var/log/dockerd.log 2>&1 </dev/null &"
const dockerReady = "[ ! -x /usr/sbin/dockerd ] || { for i in $(seq 1 300); do docker info >/dev/null 2>&1 && exit 0; sleep 0.2; done; " +
  "echo 'Docker daemon did not start:' >&2; tail -20 /var/log/dockerd.log >&2; exit 1; }"
/** A test job's Container: dockerd, then `docker load` of the image's test-image archives in the
 * background, during checkout and install. /tmp/replay-images records when each finished
 * (`started <ms>`, `dockerd <ms>`, `loaded <exit> <ms>`); the job's pre-pull step waits for it. */
const loadTestImages = "echo \"started $(date +%s%3N)\" >> /tmp/replay-images; PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin; " +
  "rm -f /var/run/docker.pid /var/run/docker.sock /var/run/docker/containerd/containerd.pid; " +
  "setsid /usr/sbin/dockerd >/var/log/dockerd.log 2>&1 </dev/null & " +
  "setsid sh -c 'for i in $(seq 1 600); do docker info >/dev/null 2>&1 && break; sleep 0.05; done; echo \"dockerd $(date +%s%3N)\" >> /tmp/replay-images; " +
  "ls /opt/test-images/*.tar | xargs -P 6 -n 1 docker load --quiet --input > /tmp/replay-images.log 2>&1; " +
  "echo \"loaded $? $(date +%s%3N)\" >> /tmp/replay-images' >/dev/null 2>&1 </dev/null &"

/** Builds the image: the managed image plus Docker Engine, as the host's in-run CI.image build does. */
const builder: Cloudflare.WorkspaceContainerOptions = {
  image: "cloudflare/debian-trixie", instance: "standard-4", loginShell: false,
  setupCommand: "set -eu; apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install --yes -qq --no-install-recommends " +
    "ca-certificates git docker.io docker-cli docker-buildx iptables >/dev/null && rm -rf /var/lib/apt/lists/*; mkdir -p /workspace",
  startCommand: startDockerd, readyCommand: dockerReady,
}

/** Effect's jobs: the lockfile's toolchain image on standard-4 (4 vCPU, 12 GiB), like GitHub's
 * 4-vCPU runners, one Container per job. Only the test jobs start dockerd and load the test images. */
const replayContainer = (imageRef: string, docker: boolean): Cloudflare.WorkspaceContainerOptions => ({
  image: imageRef, instance: "standard-4", loginShell: false,
  startCommand: docker ? loadTestImages : "echo \"started $(date +%s%3N)\" >> /tmp/replay-images",
  // An init that reaps orphans, like systemd on GitHub's runners: `sleep infinity` as PID 1 leaves
  // killed grandchildren as zombies, which fails Effect's process-group kill tests.
  entrypoint: ["/usr/bin/tini", "-s", "--", "sleep", "infinity"],
})

/** A job's own view of the Workflow's steps: its step names are prefixed with `<job>/`, so the
 * jobs' runners (each with its own checkout, plan and action steps) share one instance. */
const prefixed = (step: WorkflowStep, prefix: string): WorkflowStep => {
  // `step` is an RPC stub: call its methods directly (no Proxy, no Function.prototype.call).
  const target = step as unknown as Record<"do" | "sleep" | "sleepUntil" | "waitForEvent", (...args: Array<unknown>) => Promise<unknown>>
  return {
    do: (name: string, ...rest: Array<unknown>) => target.do(`${prefix}/${name}`, ...rest),
    sleep: (name: string, ...rest: Array<unknown>) => target.sleep(`${prefix}/${name}`, ...rest),
    sleepUntil: (name: string, ...rest: Array<unknown>) => target.sleepUntil(`${prefix}/${name}`, ...rest),
    waitForEvent: (name: string, ...rest: Array<unknown>) => target.waitForEvent(`${prefix}/${name}`, ...rest),
  } as unknown as WorkflowStep
}

const imageWorkflow = (image: string) => {
  const checkout = CI.action("checkout", function* () {
    const source = yield* CI.Source
    return function* () {
      return yield* source.checkout
    }
  })
  const build = CI.action("build image", function* () {
    const repository = yield* checkout()
    // The context is the repository root: the Dockerfile COPYs the lockfile (and its image name hashes it).
    return () => repository.exec(`start=$(date +%s); docker build --platform linux/amd64 --file .cloudflare/ci/Dockerfile --tag effect-replay/${image} . ` +
      ">/tmp/build.log 2>&1 || { tail -c 4000 /tmp/build.log; exit 1; }; " +
      `echo "REPLAY_BUILD seconds=$(( $(date +%s) - start )) bytes=$(docker image inspect --format '{{.Size}}' effect-replay/${image})"; ` +
      "grep -E 'DONE|pnpm-store|/images' /tmp/build.log | tail -c 600", { cache: false })
  }, { timeout: "60 minutes" })
  const push = CI.action("push image", function* () {
    const repository = yield* build()
    return () => repository.exec([
      "set -eu", 'export DOCKER_CONFIG="$(mktemp -d)"', 'trap \'rm -rf "$DOCKER_CONFIG"\' EXIT',
      'printf %s "$REGISTRY_PASSWORD" | docker login registry.cloudflare.com --username "$REGISTRY_USER" --password-stdin >/dev/null',
      `docker tag effect-replay/${image} "$REGISTRY_REPOSITORY:${image}"`,
      `docker push "$REGISTRY_REPOSITORY:${image}" >/tmp/push.log 2>&1 || { tail -c 3000 /tmp/push.log; exit 1; }`,
      "tail -3 /tmp/push.log",
    ].join("\n"), { cache: false })
  }, { timeout: "30 minutes" })
  return CI.workflow(`build ${image}`, () => push())
}

/** One replayed commit: the source is the Artifacts repository, read through the
 * ARTIFACTS binding (a short-lived read token reaches only the runner's Git proxy). */
export class ReplayWorkflow extends WorkflowEntrypoint<Environment, ReplayParameters> {
  override async run(event: Readonly<WorkflowEvent<ReplayParameters>>, step: WorkflowStep) {
    const parameters = event.payload
    if (!/^[a-f0-9]{40}$/.test(parameters.revision ?? "")) throw new NonRetryableError("A full commit SHA is required")
    const image = parameters.mode === "image"
    if (image && (!/^image-[a-f0-9]{12}$/.test(parameters.image ?? "") || !parameters.registry))
      throw new NonRetryableError("An image build needs its image name and registry login")
    if (!image && !/^registry\.cloudflare\.com\/[a-f0-9]{32}\/[a-z0-9._-]{1,128}@sha256:[a-f0-9]{64}$/.test(parameters.imageRef ?? ""))
      throw new NonRetryableError("A replay needs a digest-pinned image in the account's registry")
    const remote = await step.do("source:repository", async () => {
      using repo = await this.env.ARTIFACTS.get(this.env.REPLAY_REPOSITORY)
      return (await repo.info()).remote
    })
    const binding = (this.ctx.exports as unknown as { WorkspaceContainer: DurableObjectNamespace }).WorkspaceContainer
    const runEvent = { type: "workflow_dispatch", payload: {}, revision: parameters.revision,
      source: { kind: "git", repository: remote, revision: parameters.revision } } as const
    const withCheckoutToken = async (checkout: (token: string) => Promise<void>) => {
      using repo = await this.env.ARTIFACTS.get(this.env.REPLAY_REPOSITORY)
      const token = await repo.createToken("read", 600)
      try { await checkout(token.plaintext) } finally { await repo.revokeToken(token.plaintext).catch(() => false) }
    }
    const runIn = async <A>(runner: Cloudflare.Runner, jobStep: WorkflowStep, definition: CI.Workflow<A>) => {
      await Cloudflare.planWorkspaceFanout(runner, jobStep, definition, runEvent)
      return (await Effect.runPromise(CI.run(definition, {
        ci: true, env: "cloudflare", event: runEvent, output: "silent", source: runner.source,
        executor: runner.executor, actionExecutor: runner.actionExecutor,
        workspaceFileSystem: runner.fileSystem, workspacePersistence: runner.persistence,
      }))).plan
    }
    if (image) {
      const runner = Cloudflare.makeRunner({
        binding, step, workspaceId: event.instanceId, repository: remote, revision: parameters.revision,
        container: builder, cache: false, withCheckoutToken,
        // Only the push command gets the registry login.
        commandEnvironment: async (stepId: string) => stepId === "push image" ? {
          REGISTRY_REPOSITORY: parameters.registry!.repository, REGISTRY_USER: parameters.registry!.username,
          REGISTRY_PASSWORD: parameters.registry!.password,
        } : {},
      })
      return runIn(runner, step, imageWorkflow(parameters.image!))
    }
    // Every job at once, each in its own Container (Durable Object `<instance>:job=<name>`) from the
    // image: checkout, offline install, the job. Nothing is snapshotted or restored.
    const jobs = selectJobs(parameters.jobs)
    const results = await Promise.allSettled(jobs.map(job => {
      const jobStep = prefixed(step, job.name)
      const runner = Cloudflare.makeRunner({
        binding, step: jobStep, workspaceId: `${event.instanceId}:job=${job.name}`, repository: remote, revision: parameters.revision,
        container: replayContainer(parameters.imageRef!, usesDocker(job)), cache: false, withCheckoutToken,
      })
      return runIn(runner, jobStep, jobWorkflow(job))
    }))
    const failed = results.flatMap((result, index) => result.status === "rejected" ? [`${jobs[index]!.name}: ${String(result.reason).slice(0, 300)}`] : [])
    if (failed.length) throw new Error(`Jobs failed to run: ${failed.join("; ")}`.slice(0, 2000))
    return { jobs: jobs.length }
  }
}

export default { fetch: () => new Response("effect-replay bench: start runs with scripts/replay.ts", { status: 404 }) }
