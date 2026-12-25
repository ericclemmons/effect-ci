import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"

/** When a push to the protected default branch lands: after its checks passed (`"queue"`), or before they ran (`"first"`). */
export const Landing = Context.Reference<"queue" | "first">("@effect-ci/Landing", { defaultValue: () => "queue" })

/** The layers that say something about the whole workflow to a host. The others `CI.provide` takes are notifiers. */
export type SettingLayer = Layer.Layer<never>
const settings = new WeakSet<object>()
const setting = (layer: SettingLayer): SettingLayer => { settings.add(layer); return layer }
export const isSetting = (layer: object): layer is SettingLayer => settings.has(layer)

/**
 * A push to `main` waits in line, on top of what is ahead of it, and lands once its `MergeQueue` checks pass. This is the default:
 *
 *     export default CI.on(["Push", "MergeQueue"], checks).pipe(CI.provide(CI.mergeQueue))
 */
export const mergeQueue: SettingLayer = setting(Layer.succeed(Landing, "queue"))

/**
 * A push to `main` lands at once, and its `Push` checks run after it. A red one starts `MainFailed`, for an agent to fix:
 *
 *     export default CI.on({ Push: checks, MainFailed: fix }).pipe(CI.provide(CI.landFirst))
 *
 * `main` can be red then. The `ci.ts` that `main` is at decides, never the one being pushed.
 */
export const landFirst: SettingLayer = setting(Layer.succeed(Landing, "first"))

const given = new WeakMap<object, ReadonlyArray<SettingLayer>>()
export const giveSettings = (workflow: object, layers: ReadonlyArray<SettingLayer>) => { given.set(workflow, layers) }
export const settingsOf = (workflow: object): ReadonlyArray<SettingLayer> => given.get(workflow) ?? []
/** What a workflow was given with `CI.provide`; the last one counts. */
export const landingOf = (workflow: object): "queue" | "first" =>
  settingsOf(workflow).reduce((_, layer) => Effect.runSync(Landing.pipe(Effect.provide(layer))), "queue" as "queue" | "first")
