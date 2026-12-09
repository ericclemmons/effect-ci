import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { dirname, join, relative, resolve, sep } from "node:path"
import { imageName } from "@effect-ci-testbed/ci"

export interface WorkflowImage {
  /** `image-<content hash>`, the name CI.Image computes in the run. */
  readonly name: string
  /** Absolute Dockerfile path; its directory is the build context. */
  readonly dockerfile: string
}

const skipped = new Set(["node_modules", ".git", ".alchemy", "dist", ".turbo", ".wrangler", ".standalone-runtime"])
const call = /\bCI\.Image\(\s*(["'`])([^"'`\n]{1,300})\1\s*\)/g

/** Every Dockerfile a project's workflows ask for with `CI.Image("<path>")`,
 * found in each `.cloudflare/ci/*.ts` below `directory`. The path is relative to
 * the project, the directory holding `.cloudflare`, as it is in the run. */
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
        const dockerfile = resolve(project, path!)
        if (relative(project, dockerfile).startsWith(`..${sep}`) || !existsSync(dockerfile))
          throw Error(`${relative(directory, join(ci, file))}: CI.Image("${path}") must name a Dockerfile inside the project`)
        const name = imageName(readFileSync(dockerfile))
        if (!images.has(name)) images.set(name, { name, dockerfile })
      }
    }
  }
  if (existsSync(directory)) visit(directory)
  return [...images.values()].sort((a, b) => a.name.localeCompare(b.name))
}

export const buildContext = (image: WorkflowImage) => ({ context: dirname(image.dockerfile), dockerfile: image.dockerfile })
