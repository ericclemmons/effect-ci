/** What a `CI.image` is built from, as the host reads it from the run's own commit.
 *
 * The project names its image (`image-<12 hex>`), and any branch's workflow can name any image. So
 * that name is a label for steps and Containers, never a reason to start an image. The host starts
 * an image for a run only when it was built from the same Dockerfile and build context, as it
 * reads them here from Git. Content it can't read has no identity: the run builds its own image. */

import { readEntries } from "./read-object.ts"

/** The parts of an Artifacts repository this reads. */
export interface ImageSource {
  readonly readCommit: (revision: string) => Promise<{ readonly treeHash: string } | null>
  readonly readTree: (hash: string) => Promise<ReadonlyArray<{ readonly name: string; readonly type: string; readonly hash: string }> | null>
  readonly readBlob: (hash: string) => Promise<{ readonly arrayBuffer: () => Promise<ArrayBuffer> } | null>
}

const sha256 = async (value: unknown) => Array.from(
  new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(value)))),
  byte => byte.toString(16).padStart(2, "0")).join("")

const instructions = new Set(["ADD", "ARG", "CMD", "COPY", "ENTRYPOINT", "ENV", "EXPOSE", "FROM", "HEALTHCHECK", "LABEL", "MAINTAINER", "RUN", "SHELL", "STOPSIGNAL", "USER", "VOLUME", "WORKDIR"])
const plainPath = /^[A-Za-z0-9_@+./-]+$/

/** The files and directories of its context a Dockerfile's build can read, or undefined when it may read
 * anything: the build is then given all of it. It is given these and nothing else (host-images.ts, and
 * workflow-images.ts for a deploy), so a read this misses fails the build: it never makes an old image pass for a new one. */
export const buildInputs = (dockerfile: string): ReadonlyArray<string> | undefined => {
  // Another frontend, another escape character, or text that isn't instructions.
  if (/^\s*#\s*escape\s*=/im.test(dockerfile) || /^\s*#\s*syntax\s*=(?!\s*(docker\.io\/)?docker\/dockerfile(:1[\w.]*)?(@sha256:\w+)?\s*$)/im.test(dockerfile) || dockerfile.includes("<<")) return undefined
  const lines = dockerfile.split(/\r?\n/).filter(line => !/^\s*(#|$)/.test(line)).join("\n").replace(/\\[ \t]*\n/g, " ").split("\n")
  const inputs = new Set<string>()
  for (const line of lines) {
    const [, instruction = "", rest = ""] = /^\s*(\S+)\s*(.*?)\s*$/.exec(line) ?? []
    const name = instruction.toUpperCase()
    if (!instructions.has(name)) return undefined
    // A bind mount, the default type, reads the context.
    if (name === "RUN" && (rest.match(/--mount/g) ?? []).length !== (rest.match(/--mount=(\S*,)?type=(cache|secret|ssh|tmpfs)\b/g) ?? []).length) return undefined
    if (name !== "COPY" && name !== "ADD") continue
    const [, flags = "", operands = ""] = /^((?:--\S+\s+)*)(.*)$/.exec(rest) ?? []
    if (/(^|\s)--from=/.test(flags)) continue
    const list = /^\[(\s*"[^"\\]*"\s*,)+\s*"[^"\\]*"\s*\]$/.test(operands) ? Array.from(operands.matchAll(/"([^"\\]*)"/g), match => match[1]!) : operands.split(/\s+/)
    if (list.length < 2) return undefined
    for (const source of list.slice(0, -1)) {
      if (name === "ADD" && /^https?:\/\/[^$]+$/.test(source) && !/\.git([#?/]|$)/.test(source)) continue
      // A pattern reads the directory it is in.
      const pattern = source.search(/[*?[]/), path = pattern < 0 ? source : source.slice(0, source.lastIndexOf("/", pattern) + 1)
      const parts = path.split("/").filter(part => part !== "" && part !== ".")
      if (!parts.length || parts.includes("..") || !plainPath.test(path)) return undefined
      inputs.add(parts.join("/"))
    }
  }
  return [...inputs]
}

/** What an image is built from. */
export interface ImageContent {
  /** Names it: the same only for the same Dockerfile, at the same path, and the same files for its build. */
  readonly key: string
  /** The paths its build is given, below the Dockerfile's directory. Undefined: all of it. */
  readonly inputs?: ReadonlyArray<string>
  /** The `.gitattributes` that change how a checkout writes them, from the repository's root, there or not. */
  readonly attributes: ReadonlyArray<string>
}

/** The key's form: a host's image whose key has an older one can't be started again. */
const keyForm = "v2-"
export const currentKey = (key: string | undefined) => key?.startsWith(keyForm) ?? false

/** What the Dockerfile at `path` in `revision` is built from, or undefined when the host can't tell.
 * Throws when a folder can't be read: taken for absent, it would name another content's image. */
export const committedImage = async (source: ImageSource, revision: string, path: string): Promise<ImageContent | undefined> => {
  const root = (await source.readCommit(revision))?.treeHash
  if (!root) return undefined
  type Entries = NonNullable<Awaited<ReturnType<ImageSource["readTree"]>>>
  const trees = new Map<string, Promise<Entries>>()
  const tree = (hash: string) => trees.get(hash) ?? trees.set(hash, readEntries("one of the commit's folders", hash, id => source.readTree(id))).get(hash)!
  /** A linked directory on the way would lead to files this doesn't see. */
  const find = async (at: string, parts: ReadonlyArray<string>) => {
    let entry: { readonly type: string; readonly hash: string } | undefined = { type: "tree", hash: at }
    for (const part of parts) entry = entry?.type === "tree" ? (await tree(entry.hash)).find(({ name }) => name === part) : undefined
    return entry
  }
  const isFile = (type: string | undefined) => type === "blob" || type === "exec"
  const directories = path.split("/"), file = directories.pop()!
  const context = await find(root, directories), dockerfile = context?.type === "tree" ? await find(context.hash, [file]) : undefined
  if (!context || !dockerfile || !isFile(dockerfile.type)) return undefined
  const text = await source.readBlob(dockerfile.hash)
  if (!text) return undefined
  const named = buildInputs(new TextDecoder().decode(await text.arrayBuffer()))
  const ignores = (await Promise.all([".dockerignore", `${file}.dockerignore`].map(async name => ({ name, entry: await find(context.hash, [name]) })))).filter(({ entry }) => entry)
  const found = named && await Promise.all([...new Set([file, ...ignores.map(({ name }) => name), ...named])].sort()
    .map(async name => ({ name, entry: await find(context.hash, name.split("/")) })))
  // One that is missing, or a link, a submodule or an odd name: the build is given the whole directory.
  const inputs = found?.every(({ name, entry }) => (isFile(entry?.type) || entry?.type === "tree") && plainPath.test(name)) ? found : undefined
  const above = new Set([path, ...(inputs ?? []).map(({ name }) => [...directories, name].join("/"))].flatMap(name =>
    name.split("/").map((_, index, parts) => [...parts.slice(0, index), ".gitattributes"].join("/"))))
  const attributes = [...above].sort()
  const key = keyForm + await sha256(["ci-image", path,
    await Promise.all(attributes.map(async name => (await find(root, name.split("/")))?.hash ?? null)),
    ...(inputs ? [inputs.map(({ name, entry }) => [name, entry!.type, entry!.hash])]
      // The repository's root as a context holds `.git`: each commit is its own.
      : [context.hash, directories.length ? null : revision])])
  return { key, attributes, ...(inputs ? { inputs: inputs.map(({ name }) => name) } : {}) }
}

/** An image's name in the host's records and its registry: one repository's, for one content. */
export const imageRecordName = async (repo: string, content: string) => `image-${await sha256(["ci-image-record", "v1", repo, content])}`

/** The name of an image whose content the host couldn't read: this run's alone, never looked up. */
export const unreadImageName = async (run: string, path: string) => `image-${await sha256(["ci-image-unread", "v1", run, path])}`

export const isImageRecordName = (value: unknown): value is string => typeof value === "string" && /^image-[0-9a-f]{64}$/.test(value)

/** The images a host deploy bound, by content (`EFFECT_CI_IMAGES`, workflow-images.ts imageList). */
export const boundImage = (images: string | undefined, content: string): string | undefined =>
  (images ?? "").split(",").map(entry => entry.split("=")).find(([, built]) => built === content)?.[0]
