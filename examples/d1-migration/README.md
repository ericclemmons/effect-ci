# Update your D1 database before deploying a Worker

Make database migration a prerequisite of deployment, including when deploy is
selected directly.

```text
build → migrate database → deploy worker
```

The snippets on this page come from this example's files, which CI runs end to
end.

## Declare the database

In `cloudflare.config.ts`, bind a D1 database to the Worker:

[`cloudflare.config.ts`](./cloudflare.config.ts "source {9}")

Add the migration that creates the table:

[`migrations/0001_create_users.sql`](./migrations/0001_create_users.sql "source")

## Encode the order in steps

Create `.agents/ci/actions.ts`. Check out and build the Worker:

[`.agents/ci/actions.ts`](./.agents/ci/actions.ts#L1-L13 "source")

The migrate step requires the build and applies migrations to local D1:

[`.agents/ci/actions.ts`](./.agents/ci/actions.ts#symbol=migrate "source")

The deploy step requires the migration, so selecting deploy directly still
migrates first. It retries a failed deploy:

[`.agents/ci/actions.ts`](./.agents/ci/actions.ts#symbol=deploy "source {2}")

## Define the workflow

Create `.agents/ci.ts`. It deploys on pull requests, pushes to `main`, and
manual runs:

[`.agents/ci.ts`](./.agents/ci.ts "source")

## Run it

```sh
cd examples/d1-migration
EFFECT_CI_EVENT=workflow_dispatch effect-ci run
```

A plain `effect-ci run` is a push of your branch: off `main`, it skips the deploy.

This applies the migration to local D1 and dry-runs deployment. No production
database changes. Use `cf` 1.0.0-beta.24 or later: earlier versions can leave
the local runtime's file watcher open, so `cf d1 --local` never exits on Linux.

For production, supply the database ID and deployment credentials through the
runner.

## Rollback is not filesystem rewind

Prefer compatible expand/contract migrations; a filesystem rollback
cannot reverse D1. Only attach a database reversal when the project defines it
as safe.

This example attaches one to the migrate step with `.pipe(CI.rollback(…))`. It drops the
table and removes the migration record:

[`.agents/ci/actions.ts`](./.agents/ci/actions.ts#symbol=rollbackMigration "source")

See [Rollback](../rollback-compensation) for how compensation runs.
