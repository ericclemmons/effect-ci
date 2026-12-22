import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

/** A temporary folder that resolves packages as `folder` of this repository does, but is outside the
 * checkout: anything that reads the checkout meanwhile (a formatter, a copy of an example) never sees it.
 * `using` removes it. */
export const outsideCheckout = (folder = "."): { readonly directory: string } & Disposable => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "effect-ci-outside-")))
  const remove = () => rmSync(root, { recursive: true, force: true })
  try {
    const parts = folder.split("/").filter(part => part !== ".")
    for (let depth = 0; depth <= parts.length; depth++) {
      const path = parts.slice(0, depth).join("/")
      mkdirSync(join(root, path), { recursive: true })
      const modules = resolve(path, "node_modules")
      if (existsSync(modules)) symlinkSync(modules, join(root, path, "node_modules"), "dir")
    }
    return { directory: join(root, ...parts), [Symbol.dispose]: remove }
  } catch (error) {
    remove()
    throw error
  }
}
