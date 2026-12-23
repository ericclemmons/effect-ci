# Run a Turborepo without writing a workflow

Already have a `turbo.json`? Run its tasks by name. Turborepo's own plan is the
plan, and one `turbo run` does the work.

The snippets on this page come from this example's files, which CI runs end to
end.

## Start with your turbo.json

Two browser apps, a storefront and an inventory dashboard, use one shared
TypeScript library:

[`turbo.json`](./turbo.json#json=tasks "source")

The root scripts are the usual ones. They aren't needed: a name in `turbo.json`
is enough.

[`package.json`](./package.json#json=scripts "source")

## Run them

```sh
effect-ci plan lint test build
effect-ci run lint test build
effect-ci run lint test build
```

Each task is a step: `@turbo-ci/web#build` waits for `@turbo-ci/core#build`, and
nothing is built twice. The second run reuses all eight from Turborepo's cache.
When a test fails, tasks that don't need it still finish.

```sh
effect-ci run deploy
```

Both apps deploy, and their builds are reused. `cf deploy` gets `--dry-run` here, so
nothing is deployed: leave it out in your own project. A push without an `.agents/ci.ts`
doesn't run `deploy`.

- `effect-ci run --force` passes `--force` to Turborepo.
- A root script that does something else than `turbo run` wins over the task of
  the same name.
- A root script like `"ci": "npm run lint && npm run test"`, where each part is a
  `turbo run`, shows the tasks too. The tests start once every lint passed.
- Before the dependencies are installed, a plan shows the one `turbo run`.
- With Yarn's Plug'n'Play each root script is one step.

Add an `.agents/ci.ts` when you need more, such as an approval before a deploy.

## Run on your host

`effect-ci push`, or a plain `git push`, runs `lint`, `test` and `build` as one
check on one machine. When it ends, the push shows each task with its result
and its time.

- A push that changes nothing Turborepo's tasks read, such as an empty commit or
  the README, reuses the whole check.
- After any other change every task runs: Turborepo's cache isn't kept between
  two pushes.
- `cache: false` in `turbo.json` means a task always runs locally. On a push the
  whole check is still reused when nothing it read has changed. To run something
  on every push, use `CI.always` in an `.agents/ci.ts`.

To give each task a Container of its own, see
[the distributed recipe](../turbo-distributed).

## Compare with GitHub Actions

GitHub Actions runs the same command as one step, and needs `actions/cache` to
keep Turborepo's cache:

[GitHub Actions comparison](./.github/workflows/github.yml#L11-L27 "source")
