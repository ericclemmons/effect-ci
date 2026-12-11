import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { dirname, join, relative, resolve, sep } from "node:path"
import { dockerfileImageName } from "@effect-ci/ci/internal"

export interface WorkflowImage {
  /** `image-<hash>` of the Dockerfile and the context files it copies: the name CI.image computes in the run. */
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
        const name = dockerfileImageName(dockerfile)
        if (!images.has(name)) images.set(name, { name, dockerfile })
      }
    }
  }
  if (existsSync(directory)) visit(directory)
  return [...images.values()].sort((a, b) => a.name.localeCompare(b.name))
}

export const buildContext = (image: WorkflowImage) => ({ context: dirname(image.dockerfile), dockerfile: image.dockerfile })
