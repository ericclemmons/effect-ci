/**
 * Steps that share a folder. On a host a check has a Container of its own: the steps used inside it share its checkout, and so do all
 * steps of a workflow the host can't split. On your own machine every step of a run does. Two of them at the same time could write the
 * same files: a production deploy would then ship what a staging build wrote.
 *
 * - A host's steps take turns. A step keeps its turn until it ends, with every step it uses: its build, then its deploy. The steps it
 *   starts take turns among themselves. So one command after another runs in the folder.
 * - On your own machine they go on running at the same time.
 * - On both, a step that uses the files of two steps, or of one while another replaced them, gets an error instead of whichever came
 *   last. A host looks at the files. Your own machine asks the tracer which files each command wrote; what it can't trace isn't seen,
 *   and neither is a step whose own files another step replaced: `lint` and `test` may well write the same file, and both be right.
 */
import { createHash } from "node:crypto"
import { type Dirent, readdirSync, readFileSync, statSync } from "node:fs"
import { join, relative } from "node:path"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Semaphore from "effect/Semaphore"

/** A step's turn. */
interface Turn {
  readonly id: string
  /** The step that started it. */
  readonly within: Turn | undefined
  /** Steps that run, or would have run, at the same time. */
  readonly beside: Set<Turn>
  /** The steps whose files it uses, by id. */
  readonly uses: Set<string>
  /** What it wrote, with its steps, and what each file held then. */
  wrote: Map<string, string>
  /** It ran a command of its own. */
  ran: boolean
  ended: boolean
}
interface Run {
  readonly root: string
  readonly together: boolean
  /** In the order they began. */
  readonly began: Array<Turn>
}
/** The turns of what one step (or the workflow) starts. */
interface Turns { readonly one: Semaphore.Semaphore; readonly open: Set<Turn>; readonly owner: Turn | undefined; readonly run: Run }
/** Undefined: nothing here shares a folder, or a tool of the project orders its own work. */
export const FolderTurns = Context.Reference<Turns | undefined>("@effect-ci/FolderTurns", { defaultValue: () => undefined })

const turnsIn = (run: Run, owner: Turn | undefined): Turns => ({ one: Semaphore.makeUnsafe(run.together ? Infinity : 1), open: new Set(), owner, run })
/** The workflow's own steps, in the checkout at `root`. `together`: they run at the same time. */
export const firstTurns = (root: string, together: boolean): Turns => turnsIn({ root, together, began: [] }, undefined)

const withOwners = (turn: Turn | undefined): ReadonlyArray<Turn> => turn ? [turn, ...withOwners(turn.within)] : []

/** What the file holds, by its hash; undefined when it is gone. */
const contents = (path: string): string | undefined => {
  try {
    const { size, mtimeMs } = statSync(path)
    return size > 32 * 1024 * 1024 ? `${size} ${mtimeMs}` : createHash("sha1").update(readFileSync(path)).digest("hex")
  } catch { return undefined }
}
/** Dependencies, Git's own and Effect CI's own: nothing a step ships. */
const unseen = /(^|\/)(node_modules|\.git|\.effect-ci)(\/|$)/
/** The files below `root` written since `since`. */
const writtenSince = (root: string, since: number): Map<string, string> => {
  const files = new Map<string, string>()
  const visit = (folder: string): void => {
    let entries: ReadonlyArray<Dirent>
    try { entries = readdirSync(folder, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      const path = join(folder, entry.name)
      if (unseen.test(entry.name)) continue
      if (entry.isDirectory()) visit(path)
      else if (entry.isFile()) try {
        // The change time: `cp -p` and `tar` keep the other one. The file system's clock is a little behind.
        if (statSync(path).ctimeMs < since - 50) continue
        const hash = contents(path)
        if (hash !== undefined) files.set(relative(root, path), hash)
      } catch { /* It is gone. */ }
    }
  }
  visit(root)
  return files
}

/** What the current step's command wrote, as the tracer says: names from the root of the checkout. A host looks at the files instead. */
export const noteWrites = (paths: Iterable<string>): Effect.Effect<void> => Effect.map(FolderTurns, (turns) => {
  const turn = turns?.owner
  if (!turn || !turns.run.together) return
  for (const path of paths) {
    const hash = unseen.test(path) ? undefined : contents(join(turns.run.root, path))
    if (hash !== undefined) turn.wrote.set(path, hash)
  }
})

/** The first file of `used` that isn't certainly its own any more, and the steps that may have written it. */
const taken = (run: Run, turn: Turn, used: string): { readonly file: string; readonly by: ReadonlyArray<Turn> } | undefined => {
  const from = run.began.find(({ id }) => id === used)
  if (!from) return undefined
  const owners = withOwners(turn), its = withOwners(from), inside = (each: Turn) => withOwners(each).includes(from)
  const beside = new Set([...owners, ...its].flatMap(each => [...each.beside]))
  // Not what this step is part of or did itself, nor a part of `used`. A step that used `used` may change its files after it, too.
  const others = run.began.filter(other => !owners.includes(other) && !inside(other) && withOwners(other).some(each => beside.has(each)) &&
    (run.together || its.includes(other) || run.began.indexOf(other) > run.began.indexOf(from)))
  if (!others.length) return undefined
  const wrote = (each: Turn) => run.began.filter(other => withOwners(other).includes(each)).flatMap(({ wrote }) => [...wrote])
  for (const [file, hash] of run.together ? wrote(from) : from.wrote) {
    // Both wrote it at the same time, so each may have what the other wrote, whatever it holds now.
    const both = run.together ? others.filter(other => !its.includes(other) && other.wrote.has(file)) : []
    if (both.length) return { file, by: both }
    if (contents(join(run.root, file)) === hash) continue
    // Changed by one that ended and didn't write it: that was this step itself, or something outside the run.
    const by = run.together ? turn.wrote.has(file) ? [] : others.filter(other => other.wrote.has(file) || !other.ended) : others.filter(other => !its.includes(other))
    if (by.length || !run.together) return { file, by: by.length ? by : others }
  }
  return undefined
}
const checked = <E>(run: Run, turn: Turn, refused: (message: string) => E): Effect.Effect<void, E> => Effect.suspend(() => {
  for (const used of turn.uses) {
    const { file, by } = taken(run, turn, used) ?? {}
    // A step stands for the steps inside it.
    const names = by?.filter(each => !withOwners(each.within).some(owner => by.includes(owner))).map(({ id }) => id)
    if (file !== undefined) return Effect.fail(refused(`steps '${used}' and '${names!.join("' or '")}' both change ${file}, and '${turn.id}' uses it. ` + (run.together
      ? "On your own machine, steps that run at the same time share one folder: let each write to its own, or yield one after the other"
      : "Steps used by one step share its folder: let each write to its own, or use each in a step of its own")))
    // From here on nobody else changes it: this step has the turn.
    if (!run.together) turn.uses.delete(used)
  }
  return Effect.void
})
/** Before a command of a step's own: the files it uses are those the steps it asked for wrote. */
export const checkUses = <E>(refused: (message: string) => E): Effect.Effect<void, E> => Effect.flatMap(FolderTurns, (turns) => {
  const turn = turns?.owner
  if (!turn) return Effect.void
  turn.ran = true
  return checked(turns.run, turn, refused)
})

/** Runs `step` in its turn. `done`: it ran before, so this only gives its result. `uses`: steps whose files it uses without asking for them again. */
export const inTurn = <A, E, R, E2>(id: string, { done, uses = [] }: { readonly done: () => boolean; readonly uses?: ReadonlyArray<string> }, step: Effect.Effect<A, E, R>, refused: (message: string) => E2): Effect.Effect<A, E | E2, R> =>
  Effect.flatMap(FolderTurns, (turns): Effect.Effect<A, E | E2, R> => {
    if (!turns) return step
    const { run, open, owner } = turns, turn: Turn = { id, within: owner, beside: new Set(open), uses: new Set(uses), wrote: new Map(), ran: false, ended: false }
    for (const other of open) other.beside.add(turn)
    open.add(turn)
    owner?.uses.add(id)
    return turns.one.withPermits(1)(Effect.suspend((): Effect.Effect<A, E | E2, R> => {
      // Another asked for it first, and maybe still runs it.
      if (done() || run.began.some(other => other.id === id)) return step
      run.began.push(turn)
      const since = Date.now()
      return step.pipe(Effect.provideService(FolderTurns, turnsIn(run, turn)), Effect.tap(() => Effect.suspend(() => {
        if (run.together) return turn.ran ? checked(run, turn, refused) : Effect.void
        if (withOwners(turn).some(each => each.beside.size)) turn.wrote = writtenSince(run.root, since)
        return Effect.void
      })), Effect.ensuring(Effect.sync(() => { turn.ended = true })))
    })).pipe(Effect.ensuring(Effect.sync(() => { open.delete(turn) })))
  })
