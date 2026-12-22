import * as CI from "@effect-ci/ci"
import * as Schedule from "effect/Schedule"

export const checkout = CI.step("checkout", function* () {
  const source = yield* CI.Source

  return yield* source.checkout()
})

export const build = CI.step("build", function* () {
  const workspace = yield* checkout

  return yield* workspace.exec("npx cf build --mode production")
})

const rollbackMigration = CI.step("rollback database migration", function* () {
  const workspace = yield* build

  return yield* workspace.exec(
    "npx cf d1 raw 11111111-1111-4111-8111-111111111111 --sql \"DROP TABLE IF EXISTS users; DELETE FROM d1_migrations WHERE name = '0001_create_users.sql'\" --local --persist-to .effect-ci-state --quiet",
  )
})

export const migrate = CI.step("migrate database", function* () {
  const workspace = yield* build

  return yield* workspace.exec(
    "npx cf d1 migrations apply 11111111-1111-4111-8111-111111111111 --dir migrations --local --persist-to .effect-ci-state --quiet",
  )
}).pipe(CI.rollback(rollbackMigration))

export const deploy = CI.step("deploy worker", function* () {
  const workspace = yield* migrate

  return yield* workspace.exec(
    "npx cf deploy --prebuilt --mode production --dry-run",
  )
}).pipe(CI.retry({ times: 2, schedule: Schedule.exponential("1 second") }))
