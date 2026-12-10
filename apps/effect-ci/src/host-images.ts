/** Runs in a workflow's own image (CI.Image), built just in time.
 *
 * Cloudflare Containers start only images bound to the workspace Durable Object
 * class when the host deploys (`ctx.container.images`), so a Worker cannot build
 * or push an image mid-run. The closest thing: a run that needs an image the
 * host lacks records its Dockerfile, asks for a host deploy (which builds every
 * recorded Dockerfile, keyed by content), waits for the image to appear, and
 * then runs in it. Unchanged Dockerfiles keep their name, so nothing rebuilds. */

/** Parameters the run was started with; only `image` matters here. */
export interface ImageRunEvent<P> {
  readonly payload: P
}

/** The subset of a Workflow step the image path uses. */
export interface ImageSteps {
  do<T>(name: string, callback: () => Promise<T>): Promise<T>
  sleep(name: string, duration: string | number): Promise<void>
}

export interface ImageHost {
  /** The host's image for a CI.Image run, when it already started in one. */
  readonly current: (parameters: unknown) => string | undefined
  /** Whether the workspace Durable Object can start this image now. */
  readonly available: (image: string) => Promise<boolean>
  /** Record the Dockerfile for the next deploy; true when this run asked first. */
  readonly request: (image: string, dockerfile: string) => Promise<boolean>
  /** Start a host deploy, or undefined when none is configured. */
  readonly deploy: (() => Promise<void>) | undefined
  /** Checks while the deploy runs; the run gives up after the last. */
  readonly checks?: number
  readonly interval?: string
}

export interface RequiredImage {
  readonly image: string
  readonly path: string
  readonly dockerfile: string | undefined
}

/** CI_IMAGE_REQUIRED from the project's workflow, with the Dockerfile it carried. */
export const requiredImage = (error: unknown): RequiredImage | undefined => {
  const message = error instanceof Error ? error.message : String(error)
  const required = /CI_IMAGE_REQUIRED: this workflow runs in the host's "(image-[0-9a-f]{12})" image \(([^)\n]{1,200})\)/.exec(message)
  if (!required) return undefined
  const encoded = /CI_IMAGE_DOCKERFILE=([A-Za-z0-9+/=]{1,22000})/.exec(message)?.[1]
  return { image: required[1]!, path: required[2]!, dockerfile: encoded === undefined ? undefined : atob(encoded) }
}

/** Run the project's workflow; when it asks for its own image, run it once more
 * in that image, first having the host build it when no deploy has yet. */
export const inRequiredImage = async <P, R>(
  host: ImageHost, event: ImageRunEvent<P>, step: ImageSteps,
  /** `image` is set on the run again in a CI.Image; it needs step names of its own. */
  run: (event: ImageRunEvent<P>, image: string | undefined) => Promise<R>,
): Promise<R> => {
  try { return await run(event, undefined) }
  catch (error) {
    const required = requiredImage(error)
    if (!required || host.current(event.payload)) throw error
    const { image, path, dockerfile } = required
    if (!await step.do(`${image}: available`, () => host.available(image))) {
      if (dockerfile === undefined || !host.deploy)
        throw new Error(`The project workflow runs in an image built from ${path} (${image}), which this host has not built. ` +
          (dockerfile === undefined ? "Deploy the host from a commit with this Dockerfile." :
            "The host recorded it; its next deploy builds it. Set EFFECT_CI_IMAGE_DEPLOY_REPOSITORY and EFFECT_CI_IMAGE_DEPLOY_TOKEN to deploy on demand."))
      const first = await step.do(`${image}: request`, () => host.request(image, dockerfile))
      if (first) await step.do(`${image}: deploy`, () => host.deploy!())
      const checks = host.checks ?? 60
      let ready = false
      for (let check = 1; check <= checks && !ready; check++) {
        await step.sleep(`${image}: wait ${check}`, host.interval ?? "30 seconds")
        ready = await step.do(`${image}: available ${check}`, () => host.available(image))
      }
      if (!ready) throw new Error(`The host did not build ${image} (${path}) in time. Check the host deploy, then run again.`)
    }
    return await run({ ...event, payload: { ...event.payload, image } }, image)
  }
}

/** Ask GitHub Actions to deploy the host (the repository's host.yml), which
 * reads the requested images from the host and builds them. */
export const githubDeploy = (options: {
  readonly repository: string; readonly token: string; readonly stage: string
  readonly workflow?: string; readonly ref?: string; readonly fetch?: typeof fetch
}) => async () => {
  const response = await (options.fetch ?? fetch)(
    `https://api.github.com/repos/${options.repository}/actions/workflows/${options.workflow ?? "host.yml"}/dispatches`, {
      method: "POST",
      headers: { authorization: `Bearer ${options.token}`, accept: "application/vnd.github+json", "user-agent": "effect-ci-host" },
      body: JSON.stringify({ ref: options.ref ?? "main", inputs: { stage: options.stage } }),
    })
  if (!response.ok) throw new Error(`Host deploy dispatch failed: ${response.status} ${(await response.text()).slice(0, 500)}`)
}
