import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers"
import { NonRetryableError } from "cloudflare:workflows"
import * as CI from "@effect-ci/ci"
import * as Cloudflare from "@effect-ci/cloudflare"
import * as Effect from "effect/Effect"
import { imageBuildProgram } from "../../../apps/effect-ci/src/standalone-program.ts"
import { checks, imageFanout, type Shape } from "./workflow.ts"

export { GitCheckoutOutbound } from "@effect-ci/cloudflare"

const root = "examples/image-fanout/project"

/** The runner's Container, recording what each one did: started from a snapshot,
 * checked the commit out itself (a fork in the image), or took a snapshot. */
export class WorkspaceContainer extends Cloudflare.WorkspaceContainer {
  private async record<A>(operation: string, run: () => Promise<A>): Promise<A> {
    const start = Date.now()
    try { return await run() } finally {
      const events = await this.ctx.storage.get<Array<unknown>>("events") ?? []
      await this.ctx.storage.put("events", [...events, { operation, start, ms: Date.now() - start }])
    }
  }
  events() { return this.ctx.storage.get<Array<unknown>>("events") }
  private ownFork = false
  override checkout(...args: Parameters<Cloudflare.WorkspaceContainer["checkout"]>) {
    return this.ownFork ? super.checkout(...args) : this.record("checkout", () => super.checkout(...args))
  }
  override checkoutFork(...args: Parameters<Cloudflare.WorkspaceContainer["checkoutFork"]>) {
    this.ownFork = true
    return this.record("fork: start from the image, own checkout", () => super.checkoutFork(...args)).finally(() => { this.ownFork = false })
  }
  override checkpoint(...args: Parameters<Cloudflare.WorkspaceContainer["checkpoint"]>) { return this.record(`snapshot ${args[0]}`, () => super.checkpoint(...args)) }
  override realizeLive(...args: Parameters<Cloudflare.WorkspaceContainer["realizeLive"]>) { return this.record("snapshot (for a fork)", () => super.realizeLive(...args)) }
  override execute(...args: Parameters<Cloudflare.WorkspaceContainer["execute"]>) {
    const input = args[3]
    // A snapshot input this Container is not at yet is restored before the command runs.
    const from = !input ? "" : input.checkout ? " (input: checkout)" : input.id.startsWith("live:") ? " (input: live)" : ` (input: snapshot ${input.id.slice(0, 8)})`
    return this.record(`run ${args[0].slice(0, 80)}${from}`, async () => {
      const result = await super.execute(...args)
      if (result.exitCode !== 0) console.error("[image-fanout] failed", args[0], result.stderr.slice(-2000), result.stdout.slice(-2000))
      return result
    })
  }
}

export interface ImageFanoutParameters {
  /** `image`: build the project's CI image in this run and push it. `run`: the checks, in it. */
  readonly mode: "image" | "run"
  readonly repository: string
  readonly revision: string
  /** image: `image-<hash>` (CI.image's name for project/Dockerfile) and a short-lived push login. */
  readonly image?: string
  readonly registry?: { readonly repository: string; readonly username: string; readonly password: string }
  /** run: the prepared, digest-pinned image. */
  readonly imageRef?: string
  readonly shape?: Shape
}

const startDockerd = "[ -x /usr/sbin/dockerd ] || exit 0; docker info >/dev/null 2>&1 && exit 0; " +
  "rm -f /var/run/docker.pid /var/run/docker.sock /var/run/docker/containerd/containerd.pid; " +
  "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin setsid /usr/sbin/dockerd >/var/log/dockerd.log 2>&1 </dev/null &"

/** The host's image builder: the managed image plus Docker Engine. */
const builder: Cloudflare.WorkspaceContainerOptions = {
  image: "cloudflare/debian-trixie", instance: "standard-4", loginShell: false,
  setupCommand: "set -eu; apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install --yes -qq --no-install-recommends " +
    "ca-certificates git docker.io docker-cli docker-buildx iptables >/dev/null && rm -rf /var/lib/apt/lists/*; mkdir -p /workspace",
  startCommand: startDockerd,
  readyCommand: "for i in $(seq 1 300); do docker info >/dev/null 2>&1 && exit 0; sleep 0.2; done; tail -20 /var/log/dockerd.log >&2; exit 1",
}

export class ImageFanoutWorkflow extends WorkflowEntrypoint<unknown, ImageFanoutParameters> {
  override async run(event: Readonly<WorkflowEvent<ImageFanoutParameters>>, step: WorkflowStep) {
    const parameters = event.payload
    if (!/^[a-f0-9]{40}$/.test(parameters.revision ?? "")) throw new NonRetryableError("A full commit SHA is required")
    const building = parameters.mode === "image"
    if (building && (!/^image-[a-f0-9]{12}$/.test(parameters.image ?? "") || !parameters.registry))
      throw new NonRetryableError("An image build needs its image name and a registry login")
    if (!building && !/^registry\.cloudflare\.com\/[a-f0-9]{32}\/[a-z0-9._-]{1,128}@sha256:[a-f0-9]{64}$/.test(parameters.imageRef ?? ""))
      throw new NonRetryableError("A run needs a digest-pinned image in the account's registry")
    const binding = (this.ctx.exports as unknown as { WorkspaceContainer: DurableObjectNamespace }).WorkspaceContainer
    const runner = Cloudflare.makeRunner({
      binding, step, workspaceId: event.instanceId, repository: parameters.repository, revision: parameters.revision,
      // The image is the environment: no workspace cache.
      cache: false,
      ...(building ? {} : { root }),
      container: building ? builder : { image: parameters.imageRef!, instance: "standard-4", loginShell: false },
      // As on the host, only the push step gets the registry login.
      ...(building ? { commandEnvironment: async (stepId: string) => stepId === `push ${parameters.image}` ? {
        EFFECT_CI_REGISTRY_REPOSITORY: parameters.registry!.repository,
        EFFECT_CI_REGISTRY_USER: parameters.registry!.username,
        EFFECT_CI_REGISTRY_PASSWORD: parameters.registry!.password,
      } : {} } : {}),
    })
    // The host's own in-run image build: docker build from the checkout, then push.
    const definition = building ? imageBuildProgram({ image: parameters.image!, name: parameters.image!, path: `${root}/Dockerfile` })
      : imageFanout(parameters.shape ?? "image")
    const runEvent = CI.Event.Dispatch({ sha: parameters.revision, raw: { provider: "cloudflare" },
      source: { kind: "git", repository: parameters.repository, revision: parameters.revision } })
    await Cloudflare.planWorkspaceFanout(runner, step, definition, runEvent)
    const result = await Effect.runPromise(CI.run(definition, {
      ci: true, env: "cloudflare", event: runEvent, output: "silent", source: runner.source,
      executor: runner.executor, actionExecutor: runner.actionExecutor,
      workspaceFileSystem: runner.fileSystem, workspacePersistence: runner.persistence,
    }))
    return result.plan.nodes.map(node => node.id)
  }
}

interface Environment {
  readonly WorkspaceContainer: DurableObjectNamespace<WorkspaceContainer>
}

export default {
  /** `GET /events/<instance>`: what each of the run's Containers did, and when. */
  async fetch(request: Request, environment: Environment): Promise<Response> {
    const match = /^\/events\/([A-Za-z0-9_-]{1,100})$/.exec(new URL(request.url).pathname)
    if (!match) return new Response("Effect CI image fan-out example", { status: 404 })
    const instance = match[1]!
    const names = [instance, ...["install", ...checks].map(check => `${instance}:step=${check}`)]
    const events: Record<string, unknown> = {}
    for (const name of names) {
      const recorded = await (environment.WorkspaceContainer.getByName(name) as unknown as { events(): Promise<Array<unknown> | undefined> }).events()
      if (recorded?.length) events[name.slice(instance.length) || "run"] = recorded
    }
    return Response.json(events)
  },
}
