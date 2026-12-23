/**
 * Steps that share a folder. On a host a check has a Container of its own: the steps used inside it share its checkout, and so do all
 * steps of a workflow the host can't split. On your own machine every step of a run does. Two of them at the same time could write the
 * same files: a production deploy would then ship what a staging build wrote.
 *
 * - A host's steps take turns. A step keeps its turn until it ends, with every step it uses: its build, then its deploy. The steps it
 *   starts take turns among themselves. So one command after another runs in the folder, and before each one the host compares the
 *   files it uses (folder-files.ts).
 *   A server beside its tests can't take turns: `whileOthersWait` ends that.
 * - On your own machine they go on running at the same time, and only the tracer is asked: a command that read a file two steps wrote
 *   fails after it. What it can't trace isn't seen, and neither is a step whose own files another step replaced. A step whose commands
 *   are all installs doesn't count: a build may generate again what a `postinstall` did.
 */
import { statSync } from "node:fs"
import { join } from "node:path"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Semaphore from "effect/Semaphore"
import { type FolderFiles, workflowItself } from "./folder-files.ts"
import { unseen } from "./folder-look.ts"

/** A step's turn. */
interface Turn {
  readonly id: string
  /** The step that started it. */
  readonly within: Turn | undefined
  /** Steps that run, or would have run, at the same time. */
  readonly beside: Set<Turn>
  /** A command of the workflow's own. */
  readonly command: boolean
  /** The steps whose files it uses, by id. */
  readonly uses: Set<string>
  /** What it wrote, on your own machine. */
  readonly wrote: Set<string>
  /** All its own commands so far are installs. Undefined: it ran none. */
  installs: boolean | undefined
  /** A host ran a command for it. */
  ran: boolean
}
interface Run {
  readonly root: string
  /** What a host knows of the files. Undefined on your own machine, where steps run together. */
  readonly files: FolderFiles | undefined
  /** In the order they began. */
  readonly began: Array<Turn>
  /** Waiting for their turn. */
  readonly waiting: Set<Turn>
  /** How long a command may print nothing while another step waits for it to end. */
  readonly silence: number
}
/** The turns of what one step (or the workflow) starts. */
interface Turns { readonly one: Semaphore.Semaphore; readonly open: Set<Turn>; readonly owner: Turn | undefined; readonly run: Run }
/** Undefined: nothing here shares a folder, or a tool of the project orders its own work. */
export const FolderTurns = Context.Reference<Turns | undefined>("@effect-ci/FolderTurns", { defaultValue: () => undefined })

const turnsIn = (run: Run, owner: Turn | undefined): Turns => ({ one: Semaphore.makeUnsafe(run.files ? 1 : Infinity), open: new Set(), owner, run })
/** The workflow's own steps, in the checkout at `root`. Without `files` they run at the same time. */
export const firstTurns = (root: string, files: FolderFiles | undefined, silence = 10 * 60_000): Turns => turnsIn({ root, files, began: [], waiting: new Set(), silence }, undefined)

const withOwners = (turn: Turn | undefined): ReadonlyArray<Turn> => turn ? [turn, ...withOwners(turn.within)] : []

/** One install and nothing after it: `npm ci`, `pnpm install --frozen-lockfile`, `yarn`. */
const install = /^\s*(yarn|(npm|pnpm|yarn|bun|vp) (install|i|ci|clean-install)( [\w.:/@=,^~-]+)*)( --?[\w.:/@=,-]+)*\s*$/
/** Before a command of the current step's own runs, or its kept result is used. */
export const noteCommand = (command: string): Effect.Effect<void> => Effect.map(FolderTurns, (turns) => {
  if (turns?.owner) turns.owner.installs = turns.owner.installs !== false && install.test(command)
})

const isFile = (path: string) => { try { return statSync(path).isFile() } catch { return false } }
/** What the current step's command wrote, as the tracer says: names from the root of the checkout. A host looks at the files instead. */
export const noteWrites = (paths: Iterable<string>): Effect.Effect<void> => Effect.map(FolderTurns, (turns) => {
  if (turns?.owner && !turns.run.files) for (const path of paths) if (!unseen(path) && isFile(join(turns.run.root, path))) turns.owner.wrote.add(path)
})
/** The current step wanted the install its host did: what that wrote is the step's. */
export const noteHostInstall: Effect.Effect<void> = Effect.map(FolderTurns, (turns) => { if (turns?.owner) turns.run.files?.installs(turns.owner.id) })

/** The first file `read` that two steps wrote, one of them `used`: each may have what the other wrote. */
const taken = (run: Run, turn: Turn, used: string, read: ReadonlySet<string>): { readonly file: string; readonly by: ReadonlyArray<Turn> } | undefined => {
  const from = run.began.find(({ id }) => id === used)
  if (!from || from.installs) return undefined
  const owners = withOwners(turn), its = withOwners(from), inside = (each: Turn) => withOwners(each).includes(from)
  const beside = new Set([...owners, ...its].flatMap(each => [...each.beside]))
  // Not what this step is part of or did itself, nor a part of `used`. A step that used `used` may change its files after it, too.
  const others = run.began.filter(other => !other.installs && !owners.includes(other) && !its.includes(other) && !inside(other) && withOwners(other).some(each => beside.has(each)))
  for (const file of run.began.filter(other => inside(other) && !other.installs).flatMap(({ wrote }) => [...wrote])) if (read.has(file)) {
    const by = others.filter(other => other.wrote.has(file))
    if (by.length) return { file, by }
  }
  return undefined
}
/** Before a command of a step's own, on a host: the files of the steps it uses are as those left them. */
export const checkUses = <E>(refused: (message: string) => E): Effect.Effect<void, E> => Effect.flatMap(FolderTurns, (turns): Effect.Effect<void, E> => {
  const turn = turns?.owner, files = turns?.run.files
  if (!turn || !files) return Effect.void
  turn.ran = true
  // A command of the workflow's own goes on from all the workflow did.
  return Effect.tryPromise({ try: () => files.command(turn.id, withOwners(turn.within).map(({ id }) => id), turn.command ? workflowItself : turn.id),
    catch: (error) => refused(`Effect CI couldn't look at the files '${turn.id}' uses (${error instanceof Error ? error.message : String(error)}), so another step may have changed them. Run it again`) })
    .pipe(Effect.flatMap(why => why === undefined ? Effect.void : Effect.fail(refused(why))))
})
/** After it, on your own machine: so are the files it read. */
export const checkReads = <E>(paths: Iterable<string>, refused: (message: string) => E): Effect.Effect<void, E> => Effect.flatMap(FolderTurns, (turns): Effect.Effect<void, E> => {
  const turn = turns?.owner
  if (!turn || turns.run.files) return Effect.void
  const read = new Set(paths)
  for (const used of turn.uses) {
    const { file, by } = taken(turns.run, turn, used, read) ?? {}
    // A step stands for the steps inside it.
    const names = by?.filter(each => !withOwners(each.within).some(owner => by.includes(owner))).map(({ id }) => id)
    if (file !== undefined) return Effect.fail(refused(`steps '${used}' and '${names!.join("' or '")}' both change ${file}, and '${turn.id}' read it, so it may have used the wrong one. ` +
      "On your own machine, steps that run at the same time share one folder: let each write to its own, or run one deploy at a time"))
  }
  return Effect.void
})

/** Runs a step's command, which says whenever it prints. A server never ends, so the step that needs it would never get its turn: with another
 * step waiting, the output says so after half a minute, and a command that prints nothing for ten minutes fails. Nothing says for certain that it is a server, so a shorter wait could
 * fail a slow build. */
export const whileOthersWait = <A, E, R>(command: (heard: () => void) => Effect.Effect<A, E, R>, refused: (message: string) => unknown): Effect.Effect<A, E, R> =>
  Effect.flatMap(FolderTurns, (turns) => {
    const run = turns?.run, id = turns?.owner?.id
    if (!run?.files || id === undefined) return command(() => {})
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

/** Runs `step` in its turn. `done`: it ran before, so this only gives its result. `command`: it is a command of the workflow's own.
 * `uses`: steps whose files it uses without asking for them again. `wrote`: whether its own code may have written, without a command. */
export const inTurn = <A, E, R>(id: string, { done, command = false, uses = [], wrote }: { readonly done: () => boolean; readonly command?: boolean; readonly uses?: ReadonlyArray<string>; readonly wrote: () => boolean },
  step: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  Effect.flatMap(FolderTurns, (turns): Effect.Effect<A, E, R> => {
    if (!turns) return step
    const { run, open, owner } = turns, by = owner?.id ?? workflowItself
    const turn: Turn = { id, within: owner, command, beside: new Set(open), uses: new Set(uses), wrote: new Set(), installs: undefined, ran: false }
    for (const other of open) other.beside.add(turn)
    open.add(turn)
    owner?.uses.add(id)
    run.files?.asks(by, id)
    run.waiting.add(turn)
    return turns.one.withPermits(1)(Effect.suspend((): Effect.Effect<A, E, R> => {
      run.waiting.delete(turn)
      // Another asked for it first, and maybe still runs it.
      if (done() || run.began.some(other => other.id === id)) return step
      run.began.push(turn)
      const own = step.pipe(Effect.provideService(FolderTurns, turnsIn(run, turn))), { files } = run
      if (!files) return own
      // Without an answer here, the next command asks again, and fails without one.
      const asked = (look: () => Promise<void>) => Effect.promise(() => look().catch(() => {}))
      return asked(files.starts).pipe(Effect.andThen(own), Effect.tap(() => turn.ran || !wrote() ? Effect.void : asked(() => files.wrote(id))))
    })).pipe(Effect.ensuring(Effect.sync(() => { open.delete(turn); run.waiting.delete(turn); run.files?.ends(by, id) })))
  })
