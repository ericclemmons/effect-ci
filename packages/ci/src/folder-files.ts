/**
 * On a host, steps in one Container share its checkout. Just before a step's command runs, each file that the steps it uses wrote must be as
 * the last of them left it. If not, the run fails: the step would ship another's build.
 *
 * - "The steps it uses" are those it yields, and those they yield.
 * - The last one counts if it uses the others that wrote the file, or if a step yields it after them: that order is written there.
 *   Two that nothing puts in order must have left the same.
 * - What a step around it changed is meant for it.
 *
 * Two things it doesn't see: a file left over from a step it doesn't use, and one generated into node_modules (WORKFLOW.md).
 *
 * Steps take turns (folder-turns.ts), so all that changed between two looks is the work of the step that ran a command.
 */
import { type Content, type Look, unseen } from "./folder-look.ts"

interface Use { readonly id: string; /** What had ended for the step when it asked for this one. */ readonly after: ReadonlyArray<string> }
/** What the steps of a run did to the files, as it is kept while the run waits for an answer. */
export interface FolderRecord {
  readonly steps: Readonly<Record<string, { readonly uses: ReadonlyArray<Use>
    /** Every file it wrote, or removed (null), and its place in the order of all looks. */
    readonly left: Readonly<Record<string, readonly [content: Content, look: number]>> }>>
  /** The files as they are, and who left them so. */
  readonly now: Readonly<Record<string, readonly [content: Content, by: string]>>
  readonly looks: number
}
interface Step { uses: Array<Use>; readonly ended: Set<string>; readonly left: Map<string, readonly [Content, number]> }

/** What the workflow itself yields, beside what its steps do. */
export const workflowItself = "$workflow"

export const folderFiles = (options: { readonly root: string; readonly look: Look
  /** What the host's own install wrote, before any step. Undefined: that isn't known. */
  readonly installed: () => ReadonlyArray<string> | undefined
  /** What the run did before it stopped to ask. */
  readonly earlier?: { readonly record: FolderRecord | undefined; readonly ran: ReadonlySet<string> } | undefined }) => {
  const { root, look, earlier } = options
  const steps = new Map<string, Step>(), now = new Map<string, readonly [Content, string]>()
  const start = Date.now(), installs = new Set<string>(), asked = new Set<string>(), ran = new Set<string>()
  let looks = 1, base: ReadonlyArray<readonly [string, Content]> | undefined
  /** Did something since the last look: what changed is its work. */
  let wrote: string | undefined, first = !earlier
  const step = (id: string): Step => steps.get(id) ?? steps.set(id, { uses: [], ended: new Set(), left: new Map() }).get(id)!
  if (earlier?.record) {
    looks = earlier.record.looks
    for (const [id, { uses, left }] of Object.entries(earlier.record.steps)) steps.set(id, { uses: [...uses], ended: new Set(uses.map(use => use.id)), left: new Map(Object.entries(left)) })
    for (const [file, state] of Object.entries(earlier.record.now)) now.set(file, state)
  }
  const reach = (id: string, all = new Set<string>()): ReadonlySet<string> => {
    for (const use of steps.get(id)?.uses ?? []) if (!all.has(use.id)) { all.add(use.id); reach(use.id, all) }
    return all
  }
  const update = async (): Promise<void> => {
    if (wrote === undefined) return
    await begin()
    const by = wrote, at = looks++
    const changed = await look({ root, changed: true, since: start })
    // The first look has none before it, so it can't tell what is gone. Of the files known by then, it is asked.
    const gone = first && now.size ? (await look({ root, files: [...now.keys()] })).filter(([, content]) => content === null) : []
    first = false
    for (const [file, content] of [...changed, ...gone]) {
      // It wasn't there for a step before either.
      if (content === null && !now.has(file)) continue
      now.set(file, [content, by])
      step(by).left.set(file, [content, at])
    }
    wrote = undefined
  }
  /** Before the first command: what the host's install wrote. After an answer every file is new here, and the record says who wrote it. */
  const begin = async (): Promise<void> => {
    if (base) return
    base = []
    if (earlier) return void await look({ root, changed: true, since: Infinity })
    const files = options.installed()?.filter(file => !unseen(file))
    if (!files || files.length) base = await look(files ? { root, files } : { root, made: true })
    for (const [file, content] of base) now.set(file, [content, "install"])
    for (const id of installs) installedBy(id)
  }
  const installedBy = (id: string): void => { for (const [file, content] of base ?? []) if (!step(id).left.has(file)) step(id).left.set(file, [content, 0]) }
  return {
    /** `by` asks for step `id`. */
    asks: (by: string, id: string): void => {
      // After an answer, the step that asked runs again from its start.
      if (!asked.has(by)) { asked.add(by); step(by).uses = []; step(by).ended.clear() }
      const { uses, ended } = step(by)
      step(by).uses = [...uses.filter(use => use.id !== id), { id, after: [...ended] }]
    },
    ends: (by: string, id: string): void => { step(by).ended.add(id) },
    /** Step `id` wanted the install the host did. */
    installs: (id: string): void => { installs.add(id); installedBy(id) },
    /** A step starts: what changed until now is another's work. */
    starts: update,
    /** Its own code may have written, though it ran no command. */
    wrote: (id: string): Promise<void> => { wrote ??= id; return update() },
    /** The first file that isn't as the commit and the install left it, since this process started. Undefined: none, and no step ran yet. */
    touched: async (): Promise<string | undefined> => {
      if (earlier || wrote !== undefined || ran.size) return "what another step did"
      return (await look({ root, touched: true, since: performance.timeOrigin }))[0]?.[0]
    },
    /** Before step `id` runs a command. `around`: the steps it is part of. Why it can't, if it can't. */
    command: async (id: string, around: ReadonlyArray<string>, uses: string = id): Promise<string | undefined> => {
      await begin()
      // It runs again: what it wrote before the question it writes anew.
      if (!ran.has(id)) { ran.add(id); step(id).left.clear() }
      if (wrote !== id) await update()
      const used = new Set([...reach(uses)].filter(each => each !== id)), own = new Set([id, ...around])
      const lost = earlier && !earlier.record && [...used].find(each => earlier.ran.has(each))
      if (lost) return `'${id}' uses '${lost}', which ran before the question. What it wrote isn't known any more, so another step may have changed it. Run the workflow again`
      /** A step that yields `to` after `from` had ended for it, and nothing puts them the other way round. */
      const ordered = (from: string, to: string) => [uses, ...used].some(by => {
        const list = steps.get(by)?.uses ?? [], holds = (use: Use, step: string) => use.id === step || reach(use.id).has(step)
        return list.some((use, at) => holds(use, to) && list.slice(0, at).some(other => use.after.includes(other.id) && holds(other, from)))
      })
      const files = new Set([...used].flatMap(each => [...steps.get(each)?.left.keys() ?? []]))
      for (const file of [...files].sort()) {
        const writers = [...used].filter(each => steps.get(each)?.left.has(file)).sort((a, b) => steps.get(b)!.left.get(file)![1] - steps.get(a)!.left.get(file)![1])
        const last = writers[0]!, [content] = steps.get(last)!.left.get(file)!
        const other = writers.slice(1).find(each => steps.get(each)!.left.get(file)![0] !== content && !reach(last).has(each) && !reach(each).has(last) && !ordered(each, last))
        if (other) return `'${id}' uses '${other}' and '${last}', and both wrote ${file}. ${wayOut}`
        const [held, by] = now.get(file) ?? [null, last]
        if (held !== content && !own.has(by))
          return `'${id}' uses ${file} from '${last}', but '${by}' ${held === null ? "removed" : "changed"} it since. ${wayOut}, or yield '${by}' in '${id}' if it may use what '${by}' wrote`
      }
      wrote = id
      return undefined
    },
    /** What is kept while the run waits. */
    record: async (): Promise<FolderRecord> => {
      await update()
      return { looks, steps: Object.fromEntries([...steps].map(([id, { uses, left }]) => [id, { uses, left: Object.fromEntries(left) }])), now: Object.fromEntries(now) }
    },
  }
}
const wayOut = "Give each deploy its own build and make it a step of the workflow"
export type FolderFiles = ReturnType<typeof folderFiles>
