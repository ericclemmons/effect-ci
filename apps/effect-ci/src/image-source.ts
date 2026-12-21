/** What a `CI.image` is built from, as the host reads it from the run's own commit.
 *
 * The project names its image (`image-<12 hex>`), and any branch's workflow can name any image. So
 * that name is a label for steps and Containers, never a reason to start an image. The host starts
 * an image for a run only when it was built from the same Dockerfile and build context, which it
 * reads here from Git. Content it can't read has no identity: the run builds its own image. */

/** The parts of an Artifacts repository this reads. */
export interface ImageSource {
  readonly readCommit: (revision: string) => Promise<{ readonly treeHash: string } | null>
  readonly readTree: (hash: string) => Promise<ReadonlyArray<{ readonly name: string; readonly type: string; readonly hash: string }> | null>
}

const sha256 = async (value: unknown) => Array.from(
  new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(value)))),
  byte => byte.toString(16).padStart(2, "0")).join("")

/** Everything the commit gives the build. `context` is the Git tree of the Dockerfile's directory:
 * every file, mode and link in it, so an input no parser recognizes (`RUN --mount`) counts too.
 * `attributes` are the `.gitattributes` above it, which change what a checkout writes. */
export interface ImageContent {
  readonly path: string
  readonly context: string
  readonly attributes: ReadonlyArray<string | null>
  /** Set when the context is the repository's root: it then holds `.git`, so each commit is its own. */
  readonly revision?: string
}

export const contentKey = (content: ImageContent): Promise<string> => sha256(["ci-image", "v1", content.path, content.context,
  content.attributes, content.revision ?? null])

/** The content key of the Dockerfile at `path` in `revision`, or undefined when the host can't tell. */
export const committedImage = async (source: ImageSource, revision: string, path: string): Promise<string | undefined> => {
  let context = (await source.readCommit(revision))?.treeHash
  const attributes: Array<string | null> = []
  const directories = path.split("/"), file = directories.pop()
  for (const directory of directories) {
    const entries = context && await source.readTree(context)
    if (!entries) return undefined
    attributes.push(entries.find(entry => entry.name === ".gitattributes")?.hash ?? null)
    const next = entries.find(entry => entry.name === directory)
    // A linked directory would build from files this key doesn't see.
    if (next?.type !== "tree") return undefined
    context = next.hash
  }
  const dockerfile = context && (await source.readTree(context))?.find(entry => entry.name === file)
  if (!context || !dockerfile || (dockerfile.type !== "blob" && dockerfile.type !== "exec")) return undefined
  return contentKey({ path, context, attributes, ...(directories.length ? {} : { revision }) })
}

/** An image's name in the host's records and its registry: one repository's, for one content. */
export const imageRecordName = async (repo: string, content: string) => `image-${await sha256(["ci-image-record", "v1", repo, content])}`

/** The name of an image whose content the host couldn't read: this run's alone, never looked up. */
export const unreadImageName = async (run: string, path: string) => `image-${await sha256(["ci-image-unread", "v1", run, path])}`

export const isImageRecordName = (value: unknown): value is string => typeof value === "string" && /^image-[0-9a-f]{64}$/.test(value)

/** The images a host deploy bound, by content (`EFFECT_CI_IMAGES`: `image-<12 hex>=<content>`, comma-separated). */
export const boundImage = (images: string | undefined, content: string): string | undefined =>
  (images ?? "").split(",").map(entry => entry.split("=")).find(([, built]) => built === content)?.[0]
