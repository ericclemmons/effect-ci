import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import test from "node:test"
import * as CI from "@effect-ci/ci"
import * as Effect from "effect/Effect"
import * as Ref from "effect/Ref"
import { flags, mark } from "./shared-state.fixture.ts"
import { isSdk } from "./sdk-loader.ts"
import { watchShared } from "./shared-state.ts"

test("a variable that a step changes is noticed however it does, when something else goes by it", () => {
  let changed = false, count = 0, spare = 0
  const state = { changed: false, list: new Map([["a", [1]]]) }, ref = Ref.makeUnsafe(false), emitter = new EventEmitter()
  emitter.on("changed", () => { changed = true })
  class Kept { #seen = false; mark(seen: boolean) { this.#seen = seen } get seen() { return this.#seen } }
  const kept = new Kept(), isChanged = Effect.sync(() => changed), bump = () => { count++ }
  const own = CI.step("own", function* () { spare++; yield* Effect.void })
  const ways: Record<string, readonly [reads: unknown, sets: () => void, name?: string]> = {
    direct: [() => changed, () => { changed = !changed }, "changed"],
    "in a helper": [function* () { if (count) yield* own }, () => bump(), "count"],
    "in another file": [() => flags.changed, () => mark(), "flags"],
    alias: [() => state.changed, () => { const s = state; s.changed = !s.changed }, "state"],
    "deep inside": [() => state.list.size, () => { state.list.get("a")!.push(1) }, "state"],
    "a Ref": [function* () { yield* Ref.get(ref) }, () => { Effect.runSync(Ref.update(ref, (old) => !old)) }, "ref"],
    "through an Effect": [Effect.gen(function* () { if (yield* isChanged) yield* own }), () => { changed = !changed }, "changed"],
    "another step": [CI.workflow("ci", function* () { yield* CI.step("other", () => Effect.sync(() => changed)) }).effect, () => { changed = !changed }, "changed"],
    "an event": [() => changed, () => { changed = false; emitter.emit("changed") }],
    "a class": [() => kept.seen, () => kept.mark(!kept.seen), "kept"],
    "its own": [CI.workflow("ci", function* () { yield* own }).effect, () => { spare++ }],
    nothing: [CI.workflow("ci", function* () { yield* own; if (changed) yield* CI.approval({ title: "?" }) }).effect, () => {}],
  }
  for (const [way, [reads, sets, name]] of Object.entries(ways)) {
    if (way === "an event") changed = false
    const watched = watchShared([reads], new Set(["own"]), (url) => !/shared-state/.test(url) && isSdk(url))
    sets()
    assert.equal(watched.changed(), way === "an event" ? "changed" : name, way)
  }
})
