# Test and deploy a Cloudflare Worker

Lint, test and build one Worker on every branch. On `main`, deploy it too, then
ask the live Worker whether it is healthy.

```mermaid
flowchart LR
  step_install["install"]
  step_build["build"]
  step_deploy["deploy"]
  step_lint["lint"]
  step_test["test"]
  step_smoke["smoke"]
  step_install --> step_build
  step_build --> step_deploy
  step_install --> step_lint
  step_install --> step_test
  step_deploy --> step_smoke
  step_lint -.-> step_smoke
  step_test -.-> step_smoke
```

The snippets on this page come from this example's files. Our CI runs its checks
and dry-runs the deploy; it has no token to deploy with.

## Start with your Worker

Use your existing Worker. This one serves a page and a health route:

[`src/index.ts`](./src/index.ts "source")

Its settings take the Worker's name from `package.json`:

[`cloudflare.config.ts`](./cloudflare.config.ts "source")

## Add package scripts

CI calls the same package scripts that a conventional GitHub Actions job runs.
The [tests](./test/worker.test.ts) import the Worker's `fetch` handler directly.

[`package.json`](./package.json#json=scripts "source {5-6}")

The one thing to edit by hand is the address in `smoke`: replace `your-subdomain`
with your `workers.dev` subdomain. It starts with the `name` in `package.json`,
which is also the Worker's name, so rename both together. `smoke` retries, because
a new address can take a few seconds to answer.

## Define the steps

Create `.agents/ci.ts`. `lint`, `test` and `build` each start from
`CI.workspace`: this run's checkout with dependencies installed.

[`.agents/ci.ts`](./.agents/ci.ts#symbol=build "source")

`deploy` asks for the build, and `smoke` asks for the deploy, so each gets the
files of the one before it. Only the deploy command sees the token:

[`.agents/ci.ts`](./.agents/ci.ts#symbol=deploy "source {2-3}")

[`.agents/ci.ts`](./.agents/ci.ts#symbol=smoke "source {2}")

## Define the workflow

`release` starts the deploy after lint and the tests pass:

[`.agents/ci.ts`](./.agents/ci.ts#symbol=release "source")

Only a push to `main` releases. Branches, pull requests, the merge queue and the
nightly run check without deploying:

[`.agents/ci.ts`](./.agents/ci.ts#symbol=default "source {3}")

## Deploy when your content changes

Does your build put in content from a CMS? Ask for its version first, each night.
The build and the deploy run only when the answer changed:

[`.agents/ci/content-updates.ts`](./.agents/ci/content-updates.ts "source {10,13}")

Put your CMS's address in place of `https://example.com/`, and return its date or
id of the last change. [How it works](../../packages/ci/ALWAYS.md#content-from-outside-your-repository)

## Run it

On a branch, this lints, tests and builds:

```sh
effect-ci run
```

## Deploy it from your host

Let [your host](../../apps/effect-ci/SELF-HOST.md) deploy from `main`. It makes a
short-lived token for each run, so you never copy one:

```sh
ci setup --deploy-from-main
git push
```

`build`, `deploy` and `smoke` then share one Container; `lint` and `test` each
get their own.

## Deploy two environments

Give each environment a Worker of its own. With one name, staging and production
would replace each other:

```ts
// cloudflare.config.ts
export default defineConfig(({ mode }) => ({
  worker: {
    name: mode === "production" ? project.name : `${project.name}-${mode}`,
    entrypoint: "./src/index.ts",
    compatibilityDate: "2026-10-01",
  },
}))
```

Then give each a deploy step of its own, with its own build:

```ts
const deploy = (mode: string) => {
  const build = CI.step(`build-${mode}`, function* () {
    const workspace = yield* CI.workspace
    return yield* workspace.exec(`npx cf build --mode ${mode}`)
  })

  return CI.step(`deploy-${mode}`, function* () {
    const workspace = yield* build
    yield* CI.env("CLOUDFLARE_API_TOKEN")

    yield* workspace.exec(`npx cf deploy --prebuilt --mode ${mode}`)
  })
}

export const staging = deploy("staging")
export const production = deploy("production")

const release = CI.workflow("release", function* () {
  yield* CI.all([staging, production])
})
```

On your host each deploy gets its own Container. Keep both in the workflow, as
above: two builds inside one step share a folder, and a deploy that would ship the
other's files fails. On your own machine they always share one, so deploy one at a
time, and let the run use your token:

```sh
EFFECT_CI_ENV=CLOUDFLARE_API_TOKEN effect-ci run staging
```

How the build picks the environment depends on `@cloudflare/vite-plugin`:

| Version | Build command | Easy to miss |
| --- | --- | --- |
| 2, as here | `npx cf build --mode staging` | It ignores `CLOUDFLARE_ENV`, without a warning |
| 1 | `CLOUDFLARE_ENV=staging npx vite build` | `--mode` alone gives production's bindings |

With version 1 in a cached Vite+ task, list the variable, or the build never sees
it:

```ts
// vite.config.ts
run: { tasks: { build: { command: "vp build", cache: { env: ["CLOUDFLARE_ENV"] } } } }
```

## Compare with GitHub Actions

The same pipeline as one GitHub Actions job:

[GitHub Actions comparison](./.github/workflows/github.yml#L12-L28 "source")
