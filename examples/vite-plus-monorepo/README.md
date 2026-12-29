# Check a Vite+ monorepo

Five packages that use each other, and the three commands their team already
runs. Vite+ knows the order and the cache; `.agents/ci.ts` only names the
commands.

The snippets on this page come from this example's files.

[`package.json`](./package.json#json=scripts "source")

[`vite.config.ts`](./vite.config.ts "source")

[`.agents/ci.ts`](./.agents/ci.ts "source")

## Run it

```sh
ci run
```

Change `packages/web` and run it again: each step runs one package's task and
replays the other four.

On a host, a push that changes nothing a step reads starts no Container. When
a step does run there, it replays what any other branch already ran.

## Measure it

[`scripts/examples.ts`](../../scripts/examples.ts) runs the same commits with
and without shared results, from the repository's root:

```sh
node scripts/examples.ts vite-plus-monorepo --tasks apart     # without sharing
node scripts/examples.ts vite-plus-monorepo --tasks shared
node scripts/examples.ts vite-plus-monorepo --tasks correct   # deploys, Git, files in /tmp
```

`TEST_FILES=20` adds 20 slow test files to each package. What Vite+ stores and
replays inside the host's trace: [`verification/`](./verification).
