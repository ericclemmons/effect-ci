/** Runs in a workflow's own image (CI.image), built in the run when the host lacks it.
 *
 * A run starts in the host's image. When its workflow asks for another image
 * (CI_IMAGE_REQUIRED, naming its Dockerfile), the host reads that Dockerfile and its build context
 * from the run's commit (image-source.ts), then:
 *
 * 1. starts the image at once if a host deploy, or an earlier run of this repository, built it from
 *    exactly that content. The name the project gives it is a label: a branch can claim any;
 * 2. otherwise adds steps to the run: `build image-<hash>` (docker build, from
 *    the run's own checkout, with no credentials) and `push image-<hash>` (to
 *    the account's registry, with a short-lived push credential);
 * 3. prepares the pushed digest (`POST /containers/image-preparations`) and
 *    starts the workflow again in it. Cloudflare starts a prepared, digest-pinned
 *    image of the account's registry without a Worker deploy.
 *
 * A failed build or push is a failed step of the run: pushing the commit again
 * retries it. Images a run built are kept while a run used them in the last 14
 * days; each build deletes the rest from the registry and the host's list. */

import type { ImageAsk } from "./standalone-program.ts"

/** The Workflow step API the image path uses. */
export interface ImageSteps {
  do<T>(name: string, callback: () => Promise<T>): Promise<T>
}

export interface RequiredImage {
  /** The project's own name for it, `image-<sha256[:12]>`: a label, chosen by the commit. */
  readonly image: string
  /** The Dockerfile, relative to the repository root (the checkout). */
  readonly path: string
  /** All its build gets of the Dockerfile's directory (image-source.ts). Undefined: the whole of it. */
  readonly inputs?: ReadonlyArray<string>
}

/** An image as the host knows it. */
export interface IdentifiedImage extends RequiredImage {
  /** Its record and registry tag, from the repository and the content the host read (image-source.ts). */
  readonly name: string
}

/** Builds the images runs ask for, in the run. */
export interface ImageBuilder {
  /** The run's `build image-<hash>` and `push image-<hash>` steps. */
  readonly build: (required: IdentifiedImage) => Promise<void>
  /** Prepare the pushed image; returns the digest-pinned reference to start. */
  readonly publish: (name: string) => Promise<string>
  /** Delete images no run used in the retention window, except `keep`. Returns their names. */
  readonly prune: (keep: string) => Promise<ReadonlyArray<string>>
}

export interface ImageHost {
  /** The image a run was started again in, if it already was. */
  readonly current: (parameters: unknown) => string | undefined
  /** The image's identity, and what a container starts for it: its deploy-bound name, or the digest
   * a run built (recording the use). No `ref` when the host has neither. */
  readonly resolve: (required: RequiredImage) => Promise<{ readonly name: string; readonly ref?: string; readonly inputs?: ReadonlyArray<string> }>
  /** Undefined when this host cannot build images in a run. */
  readonly builder: ImageBuilder | undefined
}

/** How to run the commit again: a failed commit gets a new attempt. */
export const retryCommand = "effect-ci push"

const repositoryRoot = "/workspace/repository/"
const required = /CI_IMAGE_REQUIRED: this workflow runs in the host's "(image-[0-9a-f]{12})" image \(([^)\n]{1,300})\)/

/** A run ended because its plan asks for a CI.image. Only the host makes one (`askImage`): no error text counts. */
export class ImageAsked extends Error {
  readonly ask: ImageAsk
  constructor(ask: ImageAsk) { super(ask.message); this.ask = ask }
}

/** CI_IMAGE_REQUIRED from the project's plan. `root` is the project inside
 * the checkout, where the CLI names the Dockerfile from (or a `file:` URL, from
 * CLIs before 0.1.30). The path is project-controlled: it must stay inside the
 * checkout and be a plain path, since the build step passes it to docker. */
export const requiredImage = (message: string, root = "."): RequiredImage | undefined => {
  const match = required.exec(message)
  if (!match) return undefined
  let url: URL
  try { url = new URL(match[2]!, new URL(root === "." ? repositoryRoot : `${repositoryRoot}${root}/`, "file://")) } catch { return undefined }
  if (url.protocol !== "file:" || !url.pathname.startsWith(repositoryRoot)) return undefined
  const path = decodeURIComponent(url.pathname.slice(repositoryRoot.length))
  if (!/^[A-Za-z0-9_@./-]{1,300}$/.test(path) || path.split("/").some(part => part === "" || part === "." || part === "..")) return undefined
  return { image: match[1]!, path }
}

/** Why a run cannot have its image, and what to do about it. */
export const missingImage = ({ image, path }: RequiredImage, reason: string) =>
  `This run needs image ${image} built from ${path}, which the host doesn't have. ${reason}`

/** Run the project's workflow; when it asks for its own image, run it once more
 * in that image, building the image in this run first when the host lacks it. */
export const inRequiredImage = async <P, R>(
  host: ImageHost, event: { readonly payload: P }, step: ImageSteps, root: string,
  /** Fails with ImageAsked when the plan asks for an image. `image` is set on the run again in it; it needs step names of its own. */
  run: (event: { readonly payload: P }, image: string | undefined) => Promise<R>,
  /** The project's dependencies on top of that image (dependency-image.ts), and the image to start instead of it. */
  dependencies: (image: IdentifiedImage) => Promise<{ readonly imageRef?: string }>,
): Promise<R> => {
  try { return await run(event, undefined) }
  catch (error) {
    const asked = error instanceof ImageAsked ? requiredImage(error.ask.message, root) : undefined
    if (!asked || host.current(event.payload)) throw error
    const { image, path } = asked
    const found = await step.do(`${image}: available`, () => host.resolve(asked))
    const needed: IdentifiedImage = { ...asked, name: found.name, ...(found.inputs ? { inputs: found.inputs } : {}) }
    let ref = found.ref
    if (!ref) {
      const builder = host.builder
      if (!builder) throw new Error(missingImage(needed,
        "To build it in the run, rerun `ci setup --deploy-from-main` to give the host its token issuer, " +
        `then retry: \`${retryCommand}\`. Or deploy the host from a commit with this Dockerfile: each host deploy builds every CI.image.`))
      try {
        await builder.build(needed)
        ref = await step.do(`${image}: prepare`, () => builder.publish(needed.name))
      } catch (error) {
        throw new Error(`Building ${image} from ${path} failed: ${error instanceof Error ? error.message : String(error)}\n` +
          `Retry: ${retryCommand}`)
      }
      // Best effort: a failed cleanup never fails the run; the next build tries again.
      await step.do(`${image}: clean up images`, () => builder.prune(needed.name).catch(error => {
        console.warn("[images] cleanup failed", String(error))
        return []
      }))
    }
    const chosen = await dependencies(needed), { checked, replaced } = (error as ImageAsked).ask
    return await run({ ...event, payload: { ...event.payload, image, ...(checked.length ? { checked } : {}), ...(Object.keys(replaced).length ? { replaced } : {}), imageName: needed.name, imagePath: needed.path, imageRef: chosen.imageRef ?? ref,
      dependencies: { ...chosen, fallback: ref } } as P }, image)
  }
}

/** Images a run built and pushed, in the host's registry repository. */
export interface BuiltImage {
  readonly name: string
  readonly ref: string
  readonly usedAt: number
}

export const retentionDays = 14

/** The built images to delete: unused for the retention window, never `keep`. */
export const staleImages = (images: ReadonlyArray<BuiltImage>, keep: string, now: number): ReadonlyArray<BuiltImage> =>
  images.filter(image => image.name !== keep && now - image.usedAt > retentionDays * 86_400_000)

/** Cloudflare's managed registry, through the account API and the registry's
 * own (Docker Registry v2) API. Every call uses a short-lived credential. */
export interface Registry {
  readonly host: "registry.cloudflare.com"
  readonly accountId: string
  /** `<account>/<repository>`, the registry path images are pushed to. */
  readonly repository: string
}

const managedRegistry = "registry.cloudflare.com"

export const registry = (accountId: string, hostName: string): Registry => ({
  host: managedRegistry, accountId,
  repository: `${accountId}/${hostName.toLowerCase().replace(/[^a-z0-9._-]/g, "-")}-ci-images`,
})

export interface RegistryCredential { readonly username: string; readonly password: string }

const cloudflare = "https://api.cloudflare.com/client/v4"

const api = async <T>(fetcher: typeof fetch, token: string, path: string, body: unknown): Promise<T> => {
  const response = await fetcher(`${cloudflare}${path}`, {
    method: "POST", redirect: "manual", signal: AbortSignal.timeout(15_000),
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body),
  })
  // Never propagate response bodies: credential responses hold secrets.
  if (!response.ok) throw Error(`Cloudflare API POST ${path.replace(/[a-f0-9]{32}/g, "…")} failed (${response.status})`)
  const result = await response.json() as { success?: boolean; result?: T }
  if (result.success !== true || !result.result) throw Error(`Cloudflare API POST ${path.replace(/[a-f0-9]{32}/g, "…")} failed`)
  return result.result
}

/** `POST /accounts/:id/containers/registries/registry.cloudflare.com/credentials`
 * (Workers Containers Write): a registry login that expires on its own. */
export const registryCredential = async (target: Registry, token: string, permissions: ReadonlyArray<"push" | "pull">,
  fetcher: typeof fetch = fetch): Promise<RegistryCredential> => {
  const { username, password } = await api<{ username?: string; password?: string }>(fetcher, token,
    `/accounts/${target.accountId}/containers/registries/${managedRegistry}/credentials`, { expiration_minutes: 15, permissions })
  if (!username || !password || /[\r\n]/.test(username + password)) throw Error("Invalid registry credential")
  return { username, password }
}

const basic = (credential: RegistryCredential) => `Basic ${btoa(`${credential.username}:${credential.password}`)}`
const manifests = "application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json, " +
  "application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json"

/** The digest-pinned reference of a pushed tag. */
export const pushedImage = async (target: Registry, tag: string, credential: RegistryCredential, fetcher: typeof fetch = fetch) => {
  const response = await fetcher(`https://${managedRegistry}/v2/${target.repository}/manifests/${tag}`, {
    method: "HEAD", signal: AbortSignal.timeout(15_000), headers: { authorization: basic(credential), accept: manifests },
  })
  const digest = response.headers.get("docker-content-digest")
  if (!response.ok || !digest || !/^sha256:[a-f0-9]{64}$/.test(digest))
    throw Error(`${managedRegistry}/${target.repository}:${tag} was not pushed (${response.status})`)
  return `${managedRegistry}/${target.repository}@${digest}`
}

/** `POST /accounts/:id/containers/image-preparations` until the image is ready
 * to start. Idempotent: a prepared image answers `ready` at once. */
export const prepareImage = async (target: Registry, ref: string, token: string,
  options: { readonly fetch?: typeof fetch; readonly minutes?: number; readonly wait?: (ms: number) => Promise<void> } = {}) => {
  const wait = options.wait ?? (ms => new Promise<void>(resolve => setTimeout(resolve, ms)))
  const minutes = options.minutes ?? 5
  // A ready image is seen within 2 s: a run may wait for it.
  for (let attempt = 1; attempt <= minutes * 30; attempt++) {
    const { status, reason } = await api<{ status?: string; reason?: string }>(options.fetch ?? fetch, token,
      `/accounts/${target.accountId}/containers/image-preparations`, { image: ref })
    if (status === "ready") return ref
    if (status === "error") throw Error(`Cloudflare could not prepare ${ref}: ${reason ?? "no reason given"}`)
    await wait(2_000)
  }
  throw Error(`${ref} was not ready to start after ${minutes} minutes`)
}

export const tagsOf = async (repository: string, credential: RegistryCredential, fetcher: typeof fetch = fetch): Promise<ReadonlyArray<string>> => {
  const response = await fetcher(`https://${managedRegistry}/v2/${repository}/tags/list`, { signal: AbortSignal.timeout(15_000), headers: { authorization: basic(credential) } })
  if (response.status === 404) return []
  if (!response.ok) throw Error(`Listing ${repository} failed (${response.status})`)
  return ((await response.json()) as { tags?: string[] | null }).tags ?? []
}

/** The registry answers 204 to a delete by digest and keeps the image: only its tag deletes it. */
const deleteTag = async (repository: string, tag: string, credential: RegistryCredential, fetcher: typeof fetch) => {
  const response = await fetcher(`https://${managedRegistry}/v2/${repository}/manifests/${tag}`, {
    method: "DELETE", signal: AbortSignal.timeout(15_000), headers: { authorization: basic(credential) },
  })
  if (!response.ok && response.status !== 404) throw Error(`Deleting ${managedRegistry}/${repository}:${tag} failed (${response.status})`)
}

/** Delete images the host no longer needs, by their own tags: another repository's image can have the same
 * digest. `forget` drops the host's record, or answers false when the image is in use again. The record goes
 * first: a delete that then fails leaves an unused image, never a record of one that is gone. */
export const deleteImages = async (target: Registry, names: ReadonlyArray<string>, forget: (name: string) => Promise<boolean>,
  credential: RegistryCredential, fetcher: typeof fetch = fetch): Promise<ReadonlyArray<string>> => {
  const deleted: string[] = []
  for (const name of names) {
    if (!await forget(name)) continue
    await deleteTag(target.repository, name, credential, fetcher)
    deleted.push(name)
  }
  return deleted
}

/** A digest-pinned image in this account's managed registry: the only kind a
 * run's parameters may name for a container to start. */
export const builtImageRef = (value: unknown, accountId: string | undefined): string | undefined =>
  typeof value === "string" && accountId && value.startsWith(`${managedRegistry}/${accountId}/`) &&
    /^registry\.cloudflare\.com\/[a-f0-9]{32}\/[a-z0-9._-]{1,128}@sha256:[a-f0-9]{64}$/.test(value) ? value : undefined

/** Build a Dockerfile the host wrote (dependency-image.ts), with the checkout as its context, without its `.git`.
 * The project's own .dockerignore doesn't count: the Dockerfile's takes its place. */
export const writtenBuildCommand = (image: string, dockerfile: string, base?: RequiredImage) => [
  // On a project's CI.image: built here again from its Dockerfile, so no build needs a registry login to pull it.
  ...(base ? [dockerBuild(base)] : []),
  `d=/tmp/effect-ci-${image}; mkdir -p "$d" && cat > "$d/Dockerfile" <<'DEPENDENCIES_DOCKERFILE' && cat > "$d/Dockerfile.dockerignore" <<'DEPENDENCIES_INPUTS' || exit 1`,
  `${dockerfile}DEPENDENCIES_DOCKERFILE`,
  ".git", ".effect-ci/cache", "DEPENDENCIES_INPUTS",
  // The tracer keeps what an install reads in shared memory: Docker gives a build 64 MB.
  "{",
  `docker build --shm-size 2g --platform linux/amd64 --file "$d/Dockerfile" --tag effect-ci/${image} . 2>&1; echo $? > "$d/exit"
} | tee "$d/log" >&2`,
  // Docker ends a failed build with the whole Dockerfile, twice: longer than the end of an output that a run keeps. So
  // what the failed command printed last comes again after it, without a login in an address or Node's stack.
  `r=$(cat "$d/exit"); [ "$r" = 0 ] || { echo "the build's last lines:"; grep -aE '^#[0-9]+ [0-9.]+ .*[^ ]' "$d/log" | grep -vE '^#[0-9]+ [0-9.]+ +[0-9]+: 0x' | tail -n 20 | sed -E 's#//[^/[:space:]]*@#//…@#g' | cut -c1-300; exit "\${r:-1}"; } >&2`,
  buildProcessesGone,
].join("\n")

/** The push step's command: log in with the short-lived credential in its own
 * Docker config (removed after), tag the built image, push it. The credential
 * reaches only this command, never the build. */
export const pushCommand = (image: string, tag: string) => [
  "set -eu",
  'export DOCKER_CONFIG="$(mktemp -d)"',
  'trap \'rm -rf "$DOCKER_CONFIG"\' EXIT',
  'printf %s "$EFFECT_CI_REGISTRY_PASSWORD" | docker login registry.cloudflare.com --username "$EFFECT_CI_REGISTRY_USER" --password-stdin >/dev/null',
  `docker tag effect-ci/${image} "$EFFECT_CI_REGISTRY_REPOSITORY:${tag}"`,
  `docker push "$EFFECT_CI_REGISTRY_REPOSITORY:${tag}"`,
].join("\n")

/** Ends a build step: fails unless every process its image build started is gone. Each `RUN` has a pid
 * namespace of its own, which the kernel empties when it ends. The next command holds the registry
 * login, so nothing a project's install script or Dockerfile started may still be running. */
export const buildProcessesGone = [
  "for i in $(seq 1 50); do",
  "  left=$(grep -lE '^NSpid:([[:space:]]+[0-9]+){2,}' /proc/[0-9]*/status 2>/dev/null | wc -l)",
  "  [ \"$left\" -gt 0 ] || exit 0",
  "  sleep 0.2",
  "done",
  "echo \"$left processes the image build started are still running: not pushing it\" >&2; exit 1",
].join("\n")

/** The build step's command: the Dockerfile's own directory is the context, as in a host deploy, so
 * `COPY` reads the run's checkout. With `inputs`, a copy of those and nothing else. */
const dockerBuild = ({ image, path, inputs }: RequiredImage) => {
  const context = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "."
  if (!inputs) return `docker build --platform linux/amd64 --file '${path}' --tag effect-ci/${image} '${context}' || exit $?`
  return [`c=$(mktemp -d) && tar -C '${context}' -cf "$c.tar" ${inputs.map(input => `'./${input}'`).join(" ")} && tar -C "$c" -xf "$c.tar" && rm "$c.tar" || exit 1`,
    `docker build --platform linux/amd64 --file "$c/${path.slice(path.lastIndexOf("/") + 1)}" --tag effect-ci/${image} "$c" || exit $?`].join("\n")
}
export const buildCommand = (required: RequiredImage) => `${dockerBuild(required)}\n${buildProcessesGone}`

/** A host's own repositories in the account's registry (`<account>/<name>` from the catalog):
 * the images its stack built (`effectci-image-<hash>-<host>-<id>`, older `effectci-workspace-…`
 * and `effectci-docker-…`) and the ones its runs pushed (`<host>-ci-images`). The id is one
 * segment, so `effect-ci` never matches `effect-ci-checks`'s repositories. */
export const hostImageRepositories = (accountId: string, host: string, catalog: ReadonlyArray<string>): ReadonlyArray<string> => {
  const name = host.toLowerCase().replace(/[^a-z0-9._-]/g, "-")
  const escaped = name.replace(/[.]/g, "\\.")
  const own = new RegExp(`^${accountId}/(?:effectci-(?:image-[0-9a-f]{12}|workspace|docker)-${escaped}-[a-z0-9]{8,40}|${escaped}-ci-images)$`)
  return catalog.filter(repository => own.test(repository))
}

/** Every repository in the account's registry (Docker Registry v2 `_catalog`, following its pages). */
export const registryCatalog = async (credential: RegistryCredential, fetcher: typeof fetch = fetch): Promise<ReadonlyArray<string>> => {
  const repositories: string[] = []
  for (let path: string | undefined = "/v2/_catalog?n=1000"; path;) {
    const response: Response = await fetcher(`https://${managedRegistry}${path}`, { signal: AbortSignal.timeout(15_000), headers: { authorization: basic(credential) } })
    if (!response.ok) throw Error(`Listing ${managedRegistry} failed (${response.status})`)
    repositories.push(...((await response.json()) as { repositories?: string[] }).repositories ?? [])
    path = response.headers.get("link")?.match(/<([^>]+)>;\s*rel="next"/)?.[1]
  }
  return repositories
}

/** Delete every image of a registry repository; returns how many tags were deleted. */
export const deleteRepositoryImages = async (repository: string, credential: RegistryCredential, fetcher: typeof fetch = fetch): Promise<number> => {
  const tags = await tagsOf(repository, credential, fetcher)
  for (const tag of tags) await deleteTag(repository, tag, credential, fetcher)
  return tags.length
}
