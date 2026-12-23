/**
 * Steps that share a folder. On a host a check has a Container of its own: the steps used inside it share its checkout, and so do all
 * steps of a workflow the host can't split. On your own machine every step of a run does. Two of them at the same time could write the
 * same files: a production deploy would then ship what a staging build wrote.
 *
 * - A host's steps take turns. A step keeps its turn until it ends, with every step it uses: its build, then its deploy. The steps it
 *   starts take turns among themselves. So one command after another runs in the folder.
 *   A server beside its tests can't: `whileOthersWait` ends that.
 * - On your own machine they go on running at the same time.
 * - A step that uses the files of two steps, or of one while another replaced them, gets an error instead of whichever came last. A host
 *   compares the files before the step's command. Your own machine asks the tracer: the error comes after the command that read such a
 *   file, because two steps may well write one that nobody reads. What it can't trace isn't seen, and neither is a step whose own files
 *   another step replaced.
 * - A step whose commands are all installs counts for neither: a build may generate again what a `postinstall` did. One that installs and
 *   builds counts.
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
  /** All its own commands so far are installs. Undefined: it ran none. */
  installs: boolean | undefined
}
interface Run {
  readonly root: string
  readonly together: boolean
  /** In the order they began. */
  readonly began: Array<Turn>
  /** Waiting for their turn. */
  readonly waiting: Set<Turn>
  /** How long a command may print nothing while another step waits for it to end. */
  readonly silence: number
  /** On a host, what its installs wrote, and when: not what a step around them, or right after them, wrote. */
  readonly installed: Map<string, number>
}
/** The turns of what one step (or the workflow) starts. */
interface Turns { readonly one: Semaphore.Semaphore; readonly open: Set<Turn>; readonly owner: Turn | undefined; readonly run: Run }
/** Undefined: nothing here shares a folder, or a tool of the project orders its own work. */
export const FolderTurns = Context.Reference<Turns | undefined>("@effect-ci/FolderTurns", { defaultValue: () => undefined })

const turnsIn = (run: Run, owner: Turn | undefined): Turns => ({ one: Semaphore.makeUnsafe(run.together ? Infinity : 1), open: new Set(), owner, run })
/** The workflow's own steps, in the checkout at `root`. `together`: they run at the same time. */
export const firstTurns = (root: string, together: boolean, silence = 10 * 60_000): Turns => turnsIn({ root, together, began: [], waiting: new Set(), silence, installed: new Map() }, undefined)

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
/** The files below `root` written since `since`, without its installs' own. `installs`: they are those. */
const writtenSince = ({ root, installed }: Run, since: number, installs: boolean): Map<string, string> => {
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
        const { ctimeMs } = statSync(path), name = relative(root, path)
        if (ctimeMs < since - 50 || installed.get(name) === ctimeMs) continue
        if (installs) installed.set(name, ctimeMs)
        const hash = contents(path)
        if (hash !== undefined) files.set(name, hash)
      } catch { /* It is gone. */ }
    }
  }
  visit(root)
  return files
}

/** One install and nothing after it: `npm ci`, `pnpm install --frozen-lockfile`, `yarn`. */
const install = /^\s*(yarn|(npm|pnpm|yarn|bun|vp) (install|i|ci|clean-install)( [\w.:/@=,^~-]+)*)( --?[\w.:/@=,-]+)*\s*$/
/** Before a command of the current step's own runs, or its kept result is used. */
export const noteCommand = (command: string): Effect.Effect<void> => Effect.map(FolderTurns, (turns) => {
  if (turns?.owner) turns.owner.installs = turns.owner.installs !== false && install.test(command)
})

/** What the current step's command wrote, as the tracer says: names from the root of the checkout. A host looks at the files instead. */
export const noteWrites = (paths: Iterable<string>): Effect.Effect<void> => Effect.map(FolderTurns, (turns) => {
  const turn = turns?.owner
  if (!turn || !turns.run.together) return
  for (const path of paths) {
    const hash = unseen.test(path) ? undefined : contents(join(turns.run.root, path))
    if (hash !== undefined) turn.wrote.set(path, hash)
  }
})

/** The first file of `used` that isn't certainly its own any more, and the steps that may have written it. `read`: only these. */
const taken = (run: Run, turn: Turn, used: string, read?: ReadonlySet<string>): { readonly file: string; readonly by: ReadonlyArray<Turn> } | undefined => {
  const from = run.began.find(({ id }) => id === used)
  if (!from || from.installs) return undefined
  const owners = withOwners(turn), its = withOwners(from), inside = (each: Turn) => withOwners(each).includes(from)
  const beside = new Set([...owners, ...its].flatMap(each => [...each.beside]))
  // Not what this step is part of or did itself, nor a part of `used`. A step that used `used` may change its files after it, too.
  const others = run.began.filter(other => !other.installs && !owners.includes(other) && !inside(other) && withOwners(other).some(each => beside.has(each)) &&
    (run.together || its.includes(other) || run.began.indexOf(other) > run.began.indexOf(from)))
  if (!others.length) return undefined
  const wrote = run.together ? run.began.filter(other => inside(other) && !other.installs).flatMap(({ wrote }) => [...wrote]) : from.wrote
  for (const [file, hash] of wrote) {
    if (read && !read.has(file)) continue
    // Both wrote it, maybe at the same time: then each may have what the other wrote, whatever it holds now.
    if (run.together) {
      const both = others.filter(other => !its.includes(other) && other.wrote.has(file))
      if (both.length) return { file, by: both }
    } else if (contents(join(run.root, file)) !== hash) {
      const by = others.filter(other => !its.includes(other))
      return { file, by: by.length ? by : others }
    }
  }
  return undefined
}
const checked = <E>(turns: Turns | undefined, refused: (message: string) => E, read?: ReadonlySet<string>): Effect.Effect<void, E> => Effect.suspend(() => {
  const turn = turns?.owner
  if (!turn) return Effect.void
  for (const used of turn.uses) {
    const { file, by } = taken(turns.run, turn, used, read) ?? {}
    // A step stands for the steps inside it.
    const names = by?.filter(each => !withOwners(each.within).some(owner => by.includes(owner))).map(({ id }) => id)
    if (file !== undefined) return Effect.fail(refused(`steps '${used}' and '${names!.join("' or '")}' both change ${file}, and '${turn.id}' ${read ? "read it, so it may have used the wrong one" : "uses it"}. ` + (read
      ? "On your own machine, steps that run at the same time share one folder: let each write to its own, or yield one after the other"
      : "Steps used by one step share its folder: let each write to its own, use each in a step of its own, or yield one after the other")))
    // From here on nobody else changes it: this step has the turn.
    if (!read) turn.uses.delete(used)
  }
  return Effect.void
})
/** Before a command of a step's own, on a host: the files it uses are those the steps it asked for wrote. */
export const checkUses = <E>(refused: (message: string) => E): Effect.Effect<void, E> => Effect.flatMap(FolderTurns, turns => turns?.run.together ? Effect.void : checked(turns, refused))
/** After it, on your own machine: so are the files it read. */
export const checkReads = <E>(read: Iterable<string>, refused: (message: string) => E): Effect.Effect<void, E> =>
  Effect.flatMap(FolderTurns, turns => turns?.run.together ? checked(turns, refused, new Set(read)) : Effect.void)

/** Runs a step's command, which says whenever it prints. A server never ends, so the step that needs it would never get its turn: with another
 * step waiting, the output says so after half a minute, and a command that prints nothing for ten minutes fails. Nothing says for certain that it is a server, so a shorter wait could
 * fail a slow build. */
export const whileOthersWait = <A, E, R>(command: (heard: () => void) => Effect.Effect<A, E, R>, refused: (message: string) => unknown): Effect.Effect<A, E, R> =>
  Effect.flatMap(FolderTurns, (turns) => {
    const run = turns?.run, id = turns?.owner?.id
    if (!run || run.together || id === undefined) return command(() => {})
    let last = Date.now()
    const waiting = () => [...new Set([...run.waiting].map(turn => turn.id))].map(name => `'${name}'`), waits = () => waiting().join(", ")
    const tell = Effect.gen(function* () {
      do yield* Effect.sleep(Math.min(30_000, run.silence / 4)); while (!run.waiting.size)
      yield* Effect.logWarning(`${waits()} ${waiting().length > 1 ? "wait" : "waits"} for '${id}' to finish: they share a folder. If '${id}' never ends, start both in one command: \`node server.js & npm test\``)
      return yield* Effect.never
    })
    const watch = Effect.gen(function* () {
      for (;;) {
        yield* Effect.sleep(Math.max(last + run.silence - Date.now(), 50))
        if (Date.now() - last < run.silence) continue
        if (run.waiting.size) {
          const message = `'${id}' printed nothing for ${run.silence < 60_000 ? `${run.silence / 1000} seconds` : `${Math.round(run.silence / 60_000)} minutes`} while ${waits()} waited for it to end. ` +
            `Steps used by one step share its folder and run one after the other. If '${id}' is a server, start it in the command that needs it: \`node server.js & npm test\``
          // A race goes on without the one that failed, and says nothing.
          yield* Effect.logWarning(message)
          return yield* Effect.die(refused(message))
        }
        last = Date.now()
      }
    })
    return Effect.raceFirst(command(() => { last = Date.now() }), Effect.raceFirst(watch, tell))
  })

/** Runs `step` in its turn. `done`: it ran before, so this only gives its result. `uses`: steps whose files it uses without asking for them again. */
export const inTurn = <A, E, R>(id: string, { done, uses = [] }: { readonly done: () => boolean; readonly uses?: ReadonlyArray<string> }, step: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  Effect.flatMap(FolderTurns, (turns): Effect.Effect<A, E, R> => {
    if (!turns) return step
    const { run, open, owner } = turns, turn: Turn = { id, within: owner, beside: new Set(open), uses: new Set(uses), wrote: new Map(), installs: undefined }
    for (const other of open) other.beside.add(turn)
    open.add(turn)
    owner?.uses.add(id)
    run.waiting.add(turn)
    return turns.one.withPermits(1)(Effect.suspend((): Effect.Effect<A, E, R> => {
      run.waiting.delete(turn)
      // Another asked for it first, and maybe still runs it.
      if (done() || run.began.some(other => other.id === id)) return step
      run.began.push(turn)
      const since = Date.now()
      return step.pipe(Effect.provideService(FolderTurns, turnsIn(run, turn)), Effect.tap(() => Effect.sync(() => {
        if (run.together || !turn.installs && !withOwners(turn).some(each => each.beside.size)) return
        turn.wrote = writtenSince(run, since, turn.installs === true)
      })))
    })).pipe(Effect.ensuring(Effect.sync(() => { open.delete(turn); run.waiting.delete(turn) })))
  })
