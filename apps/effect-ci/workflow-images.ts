import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { dirname, join, relative, resolve, sep } from "node:path"
import { imageName } from "@effect-ci/ci/internal"

export interface WorkflowImage {
  /** `image-<content hash>`, the name CI.image computes in the run. */
  readonly name: string
  /** Absolute Dockerfile path; its directory is the build context. */
  readonly dockerfile: string
}

const skipped = new Set(["node_modules", ".git", ".alchemy", "dist", ".turbo", ".wrangler", ".standalone-runtime"])
// `CI.image(new URL("<path>", import.meta.url))`: the path is relative to the workflow file.
const call = /\bCI\.image\(\s*new URL\(\s*(["'`])([^"'`\n]{1,300})\1\s*,\s*import\.meta\.url\s*\)\s*\)/g

/** Every Dockerfile a project's workflows ask for with
 * `CI.image(new URL("<path>", import.meta.url))`, found in each
 * `.cloudflare/ci/*.ts` below `directory`. Each path resolves from the file
 * that names it, as `import.meta.url` does in the run, and stays in its project. */
export const workflowImages = (directory: string): ReadonlyArray<WorkflowImage> => {
  const images = new Map<string, WorkflowImage>()
  const visit = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory() || skipped.has(entry.name)) continue
      const path = join(dir, entry.name)
      if (entry.name === ".cloudflare") {
        const ci = join(path, "ci")
        if (existsSync(ci) && statSync(ci).isDirectory()) scan(dir, ci)
      } else visit(path)
    }
  }
  const scan = (project: string, ci: string) => {
    for (const file of readdirSync(ci)) {
      if (!/\.[cm]?[jt]sx?$/.test(file)) continue
      for (const [, , path] of readFileSync(join(ci, file), "utf8").matchAll(call)) {
        const dockerfile = resolve(ci, path!)
        if (relative(project, dockerfile).startsWith(`..${sep}`) || !existsSync(dockerfile))
          throw Error(`${relative(directory, join(ci, file))}: CI.image(new URL("${path}", import.meta.url)) must name a Dockerfile inside the project`)
        const name = imageName(readFileSync(dockerfile))
        if (!images.has(name)) images.set(name, { name, dockerfile })
      }
    }
  }
  if (existsSync(directory)) visit(directory)
  return [...images.values()].sort((a, b) => a.name.localeCompare(b.name))
}

export const buildContext = (image: WorkflowImage) => ({ context: dirname(image.dockerfile), dockerfile: image.dockerfile })

/** A Dockerfile a run asked the host for before any deploy built it (a pull
 * request that changed it). The host keeps it; every later deploy builds it. */
export interface RequestedImage {
  readonly name: string
  readonly dockerfile: string
}

/** Write requested Dockerfiles where a deploy can build them, each in its own
 * empty context (a requested image is built from its Dockerfile alone). Only
 * Dockerfiles whose content still hashes to their name are kept. */
export const requestedImages = (requested: ReadonlyArray<RequestedImage>, directory: string): ReadonlyArray<WorkflowImage> =>
  requested.flatMap(({ name, dockerfile }) => {
    if (!/^image-[0-9a-f]{12}$/.test(name) || imageName(dockerfile) !== name) return []
    const path = join(directory, name, "Dockerfile")
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, dockerfile)
    return [{ name, dockerfile: path }]
  })

/** The images a host deploy builds: its project's, then those runs requested. */
export const deployImages = (found: ReadonlyArray<WorkflowImage>, requested: ReadonlyArray<WorkflowImage>) => {
  const names = new Set(found.map(image => image.name))
  return [...found, ...requested.filter(image => !names.has(image.name))]
}
