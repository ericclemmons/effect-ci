import { execFileSync } from "node:child_process"
import { cpSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs"
import { basename, dirname, join, relative, resolve, sep } from "node:path"
import { dockerfileImageName } from "@effect-ci/ci/internal"
import { committedImage, currentKey, type ImageContent } from "./src/image-source.ts"

export interface WorkflowImage {
  /** `image-<hash>` of the Dockerfile and the context files it copies: the name CI.image computes in the run. */
  readonly name: string
  /** Absolute Dockerfile path; its directory is the build context. */
  readonly dockerfile: string
}

// `CI.image(new URL("<path>", import.meta.url))`: the path is relative to the workflow file.
const call = /\bCI\.image\(\s*new URL\(\s*(["'`])([^"'`\n]{1,300})\1\s*,\s*import\.meta\.url\s*\)\s*\)/g
const imported = /\b(?:from|import)\s*\(?\s*(["'])(\.{1,2}\/[^"'\n]{1,300})\1/g

/** The Dockerfiles `project`'s own workflow asks for with `CI.image(new URL("<path>", import.meta.url))`:
 * in `.agents/ci.ts` and the project's files it imports. Not those of another workflow in the
 * repository, such as an example's. One this misses is built by the run that asks for it.
 * Each path resolves from the file that names it, as `import.meta.url` does in the run, and stays in the project. */
export const workflowImages = (project: string): ReadonlyArray<WorkflowImage> => {
  const images = new Map<string, WorkflowImage>()
  const outside = (path: string) => relative(project, path).startsWith(`..${sep}`)
  const files = new Set([join(project, ".agents/ci.ts")])
  // A file added while this runs is visited too.
  for (const file of files) {
    if (!existsSync(file) || !statSync(file).isFile()) continue
    const source = readFileSync(file, "utf8")
    for (const [, , path] of source.matchAll(imported)) {
      const target = resolve(dirname(file), path!)
      if (!outside(target) && /\.[cm]?[jt]sx?$/.test(target)) files.add(target)
    }
    for (const [, , path] of source.matchAll(call)) {
      const dockerfile = resolve(dirname(file), path!)
      if (outside(dockerfile) || !existsSync(dockerfile))
        throw Error(`${relative(project, file)}: CI.image(new URL("${path}", import.meta.url)) must name a Dockerfile inside the project`)
      const name = dockerfileImageName(dockerfile)
      if (!images.has(name)) images.set(name, { name, dockerfile })
    }
  }
  return [...images.values()].sort((a, b) => a.name.localeCompare(b.name))
}

const entryTypes: Readonly<Record<string, string>> = { "040000": "tree", "100644": "blob", "100755": "exec", "120000": "symlink", "160000": "gitlink" }

/** What `image` is built from, as a run reads it from its commit (src/image-source.ts): runs start a
 * deployed image only for this content. Undefined when the build would read anything that isn't
 * committed (a changed, new or ignored file): the host then can't tell, so runs build their own. */
export const deployedContent = async (image: WorkflowImage): Promise<ImageContent | undefined> => {
  const directory = realpathSync(dirname(image.dockerfile))
  const run = (...args: ReadonlyArray<string>) => execFileSync("git", ["--literal-pathspecs", "-C", directory, ...args], { stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 * 1024 * 1024 })
  const git = (...args: ReadonlyArray<string>) => new TextDecoder().decode(run(...args)).trim()
  try {
    const root = realpathSync(git("rev-parse", "--show-toplevel"))
    const content = await committedImage({
      readCommit: async revision => ({ treeHash: git("rev-parse", `${revision}^{tree}`) }),
      readTree: async hash => new TextDecoder().decode(run("ls-tree", "--full-tree", "-z", hash)).split("\0").filter(Boolean).map(line => {
        const [meta, name] = [line.slice(0, line.indexOf("\t")), line.slice(line.indexOf("\t") + 1)], [mode, , hash] = meta.split(" ")
        return { name, type: entryTypes[mode!] ?? "other", hash: hash! }
      }),
      readBlob: async hash => new Response(new Uint8Array(run("cat-file", "blob", hash))),
    }, git("rev-parse", "HEAD"), relative(root, join(directory, basename(image.dockerfile))).split(sep).join("/"))
    if (!content) return undefined
    const read = [...content.attributes.map(path => join(root, path)), ...(content.inputs ?? ["."]).map(path => join(directory, path))]
    return git("status", "--porcelain", "--ignored", "--untracked-files=all", "--", ...read) ? undefined : content
  } catch { return undefined }
}

/** An image's build inputs for its Container resource, relative to where setup runs (`from`):
 * the deploy's state compares these props, so an absolute path would differ in every checkout
 * of the same repository. Alchemy resolves the context from the working
 * directory and the Dockerfile from its context. With `inputs`, the build gets a copy of those and nothing else. */
export const buildContext = (image: WorkflowImage & Pick<ImageContent, "inputs">, from = process.cwd()) => {
  const directory = dirname(image.dockerfile), dockerfile = basename(image.dockerfile)
  if (!image.inputs) return { context: relative(from, directory) || ".", dockerfile }
  const all = join(from, ".effect-ci-images"), context = join(all, image.name)
  rmSync(context, { recursive: true, force: true })
  mkdirSync(context, { recursive: true })
  writeFileSync(join(all, ".gitignore"), "*\n")
  for (const input of image.inputs) cpSync(join(directory, input), join(context, input), { recursive: true, verbatimSymlinks: true })
  process.once("exit", () => rmSync(all, { recursive: true, force: true }))
  return { context: relative(from, context), dockerfile }
}

/** One `CI.image` on a live host, as its Worker has it (live-settings.ts). */
export interface LiveImage {
  /** The name runs start it by. */
  readonly id: string
  /** Its digest in the account's registry. */
  readonly ref: string
  /** What it was built from (deployedContent). Undefined on a host from before that was recorded. */
  readonly content?: string
  /** The host's repositories whose deploys declared it. None: a deploy that didn't say which. */
  readonly owners: ReadonlyArray<string>
  /** This version doesn't need it: it is there to roll back to the one before. */
  readonly rollback?: true
  /** The registry repository (`<name>`) of its Container application, where the deploy's state has that one. */
  readonly recorded?: string
}

/** `EFFECT_CI_IMAGES` on the host: `<id>=<content>=<owner>+<owner>=<rollback>`, comma-separated. */
export const imageList = (images: ReadonlyArray<Pick<LiveImage, "id" | "content" | "owners" | "rollback">>): string =>
  images.map(({ id, content, owners, rollback }) => [id, content ?? "", owners.map(encodeURIComponent).join("+"), rollback ? "rollback" : ""].join("=").replace(/=+$/, "")).join(",")
export const parseImageList = (text: string | undefined): ReadonlyArray<Omit<LiveImage, "ref">> => (text ?? "").split(",").filter(Boolean).map(entry => {
  const [id = "", content, owners, rollback] = entry.split("=")
  return { id, ...(content ? { content } : {}), owners: owners ? owners.split("+").map(decodeURIComponent) : [], ...(rollback ? { rollback: true as const } : {}) }
})

/** A host's images after a deploy that declares `declared`. Several repositories may share a host, and each
 * deploy sees one, so an image goes only when no other repository has it. `repository`: whose deploy this
 * is. `inUse`: a run in progress may still start this one, so it stays until a later deploy.
 * What the live version needs and this one doesn't stays for one more deploy: a host rolled back to that version starts it. */
export const placeImages = <A extends { readonly name: string; readonly content: string }>(declared: ReadonlyArray<A>, live: ReadonlyArray<LiveImage>, repository?: string, inUse: (image: LiveImage) => boolean = () => false) => {
  const same = new Map(declared.map(image => [image, live.find(other => other.content === image.content)] as const))
  const others = live.filter(image => ![...same.values()].includes(image))
  // No run can ask for an image recorded in an older form (image-source.ts), whoever has it.
  const unneeded = others.filter(image => !currentKey(image.content) || (image.owners.length > 0 && image.owners.every(owner => owner === repository)))
  const rollback = unneeded.filter(image => !image.rollback).map(image => ({ ...image, rollback: true as const }))
  const waiting = unneeded.filter(image => image.rollback && inUse(image)), removed = unneeded.filter(image => image.rollback && !inUse(image))
  const kept = others.filter(image => !unneeded.includes(image)).map(({ rollback: _, ...image }) => ({ ...image, owners: image.owners.filter(owner => owner !== repository) }))
  const taken = new Set(live.map(image => image.id))
  return { kept, rollback, waiting, removed, declared: declared.map(image => {
    const existing = same.get(image)
    // The name leaves out what the content counts (where the Dockerfile is), so two images can have the same
    // one. A name that is taken, also by an image that goes now, isn't used again: its registry repository goes with it.
    const id = existing?.id ?? (taken.has(image.name) ? `image-${image.content.slice(-12)}` : image.name)
    // Once a deploy that couldn't say whose it was has declared an image, it has no
    // recorded owner, and another deploy of the same content doesn't make it that repository's alone.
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
