import { execFileSync } from "node:child_process"
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs"
import { basename, dirname, join, relative, resolve, sep } from "node:path"
import { dockerfileImageName } from "@effect-ci/ci/internal"
import { contentKey } from "./src/image-source.ts"

export interface WorkflowImage {
  /** `image-<hash>` of the Dockerfile and the context files it copies: the name CI.image computes in the run. */
  readonly name: string
  /** Absolute Dockerfile path; its directory is the build context. */
  readonly dockerfile: string
}

const skipped = new Set(["node_modules", ".git", ".alchemy", "dist", ".turbo", ".standalone-runtime"])
// `CI.image(new URL("<path>", import.meta.url))`: the path is relative to the workflow file.
const call = /\bCI\.image\(\s*new URL\(\s*(["'`])([^"'`\n]{1,300})\1\s*,\s*import\.meta\.url\s*\)\s*\)/g

/** Every Dockerfile a project's workflows ask for with
 * `CI.image(new URL("<path>", import.meta.url))`, found in each source file
 * under `.agents/` (the entry `.agents/ci.ts` and its helpers) below `directory`.
 * Each path resolves from the file
 * that names it, as `import.meta.url` does in the run, and stays in its project. */
export const workflowImages = (directory: string): ReadonlyArray<WorkflowImage> => {
  const images = new Map<string, WorkflowImage>()
  const visit = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory() || skipped.has(entry.name)) continue
      const path = join(dir, entry.name)
      if (entry.name === ".agents") scan(dir, path)
      else visit(path)
    }
  }
  const scan = (project: string, dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const file = join(dir, entry.name)
      if (entry.isDirectory()) {
        if (!skipped.has(entry.name)) scan(project, file)
        continue
      }
      if (!/\.[cm]?[jt]sx?$/.test(entry.name)) continue
      for (const [, , path] of readFileSync(file, "utf8").matchAll(call)) {
        const dockerfile = resolve(dir, path!)
        if (relative(project, dockerfile).startsWith(`..${sep}`) || !existsSync(dockerfile))
          throw Error(`${relative(directory, file)}: CI.image(new URL("${path}", import.meta.url)) must name a Dockerfile inside the project`)
        const name = dockerfileImageName(dockerfile)
        if (!images.has(name)) images.set(name, { name, dockerfile })
      }
    }
  }
  if (existsSync(directory)) visit(directory)
  return [...images.values()].sort((a, b) => a.name.localeCompare(b.name))
}

/** What `image` is built from, as a run reads it from its commit (src/image-source.ts): runs start a
 * deployed image only for this content. Undefined when the build would read anything that isn't
 * committed (a changed, new or ignored file): the host then can't tell, so runs build their own. */
export const deployedContent = async (image: WorkflowImage): Promise<string | undefined> => {
  const directory = realpathSync(dirname(image.dockerfile))
  const git = (...args: ReadonlyArray<string>) => execFileSync("git", ["-C", directory, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim()
  try {
    const root = realpathSync(git("rev-parse", "--show-toplevel"))
    if (git("status", "--porcelain", "--ignored", "--untracked-files=all", "--", ".")) return undefined
    const parents = relative(root, directory).split(sep).filter(Boolean)
    const attributes = parents.map((_, index) => {
      const file = [...parents.slice(0, index), ".gitattributes"].join("/")
      if (git("status", "--porcelain", "--ignored", "--", `:/${file}`)) throw Error(`${file} isn't committed`)
      return git("ls-tree", "--full-tree", "--format=%(objectname)", "HEAD", "--", file) || null
    })
    const file = [...parents, basename(image.dockerfile)].join("/")
    if (!/^(blob)$/.test(git("cat-file", "-t", `HEAD:${file}`)) || git("ls-tree", "--full-tree", "--format=%(objectmode)", "HEAD", "--", file) === "120000") return undefined
    return await contentKey({ path: file, context: git("rev-parse", `HEAD:${parents.join("/")}`), attributes,
      ...(parents.length ? {} : { revision: git("rev-parse", "HEAD") }) })
  } catch { return undefined }
}

/** An image's build inputs for its Container resource, relative to where setup runs (`from`):
 * the deploy's state compares these props, so an absolute path made a setup from another checkout
 * of the same repository rebuild every image. Alchemy resolves the context from the working
 * directory and the Dockerfile from its context. */
export const buildContext = (image: WorkflowImage, from = process.cwd()) =>
  ({ context: relative(from, dirname(image.dockerfile)) || ".", dockerfile: basename(image.dockerfile) })

/** One `CI.image` on a live host, as its Worker has it (live-settings.ts). */
export interface LiveImage {
  /** The name runs start it by. */
  readonly id: string
  /** Its digest in the account's registry. */
  readonly ref: string
  /** What it was built from (deployedContent). Undefined on a host from before that was recorded. */
  readonly content?: string
  /** The host's repositories whose landing deployed it. None: a setup did too, or a release that didn't record it. */
  readonly owners: ReadonlyArray<string>
}

/** `EFFECT_CI_IMAGES` on the host: `<id>=<content>=<owner>+<owner>`, comma-separated. */
export const imageList = (images: ReadonlyArray<Pick<LiveImage, "id" | "content" | "owners">>): string =>
  images.map(({ id, content, owners }) => [id, content ?? "", owners.map(encodeURIComponent).join("+")].join("=").replace(/=+$/, "")).join(",")
export const parseImageList = (text: string | undefined): ReadonlyArray<Omit<LiveImage, "ref">> => (text ?? "").split(",").filter(Boolean).map(entry => {
  const [id = "", content, owners] = entry.split("=")
  return { id, ...(content ? { content } : {}), owners: owners ? owners.split("+").map(decodeURIComponent) : [] }
})

/** A host's images after a deploy that declares `declared`. Several repositories share a host, and each
 * deploy sees one, so an image goes only when the one repository that has it lands a commit without it.
 * `repository`: whose landing this is; undefined for a setup, which removes none. */
export const placeImages = <A extends { readonly name: string; readonly content: string }>(declared: ReadonlyArray<A>, live: ReadonlyArray<LiveImage>, repository?: string) => {
  const same = new Map(declared.map(image => [image, live.find(other => other.content === image.content)] as const))
  const others = live.filter(image => ![...same.values()].includes(image))
  const mine = (image: LiveImage) => image.owners.length > 0 && image.owners.every(owner => owner === repository)
  const kept = others.filter(image => !mine(image)).map(image => ({ ...image, owners: image.owners.filter(owner => owner !== repository) }))
  const taken = new Set([...kept, ...same.values()].map(image => image?.id))
  return { kept, removed: others.filter(mine), declared: declared.map(image => {
    const existing = same.get(image)
    // The name leaves out files the content counts, so another repository's image can have the same one.
    const id = existing?.id ?? (taken.has(image.name) ? `image-${image.content.slice(0, 12)}` : image.name)
    // A setup can't say which repository it speaks for. Once one has declared an image, it has no
    // recorded owner, and a landing of the same content doesn't make it that repository's alone.
    const owners = repository && existing?.owners.length !== 0 ? [...new Set([...existing?.owners ?? [], repository])] : []
    return { ...image, id, owners }
  }) }
}

/** The project a packaged setup deploys: the repository it runs in, at `root`. Run anywhere else, it
 * would find none of the project's `CI.image` Dockerfiles, so it refuses. */
export const setupProject = (cwd: string, root: string): string => {
  if (!existsSync(join(cwd, ".git")))
    throw Error(`Run effect-ci setup from your repository's root: ${cwd} is not one (no .git). ` +
      "The host builds the CI.image Dockerfiles found from there.")
  return join(cwd, root)
}
