import * as CI from "@effect-ci/ci"
import * as Effect from "effect/Effect"

/** How each check gets its installed workspace.
 * - `image`: each check forks from the checkout and installs from the image's
 *   prefetched store (links only). The runner starts each fork's Container from
 *   the run's image, and it checks the commit out itself: no snapshot.
 * - `snapshot`: one shared install; every check forks from a snapshot of it. */
export type Shape = "image" | "snapshot"

/** The lockfile's packages, fetched into the image (see project/Dockerfile). */
export const install = "pnpm install --offline --frozen-lockfile --store-dir /pnpm-store"

export const checks = ["typecheck", "test", "format", "bundle"] as const

export const imageFanout = (shape: Shape) => {
  const checkout = CI.action("checkout", function* () {
    const source = yield* CI.Source
    return function* () {
      return yield* source.checkout()
    }
  })
  const installed = CI.action("install", function* () {
    const workspace = yield* checkout()
    return () => workspace.exec(install, { cache: false })
  })
  return CI.workflow("image-fanout", function* () {
    for (const check of checks)
      yield* CI.check(check, shape === "image"
        ? function* () {
          const workspace = yield* checkout()
          return () => Effect.asVoid(workspace.exec(`${install} && pnpm ${check}`, { cache: false }))
        }
        : function* () {
          const workspace = yield* installed()
          return () => Effect.asVoid(workspace.exec(`pnpm ${check}`, { cache: false }))
        })()
  })
}
