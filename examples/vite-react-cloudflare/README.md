# Start from a Vite+ React Worker

The app [the walkthrough](https://github.com/ericclemmons/effect-ci/blob/main/examples/demo/README.md) starts from:
a Vite+ React starter, a Worker API under `/api/`, `cloudflare.config.ts`,
TypeScript 7.1, and `effect-ci` as a dev dependency
for the workflow you write later. It lints, type-checks and builds clean.

## Scaffold it

```sh
pnpx tiged ericclemmons/effect-ci/examples/vite-react-cloudflare my-app
cd my-app
pnpm pkg set name=my-app
pnpm install
git init --initial-branch=main
git add .
git commit -m "feat: Create the app"
```

The name in `package.json` is also the Worker's name, so it's the page's address.

Then continue the walkthrough at [step 3](https://github.com/ericclemmons/effect-ci/blob/main/examples/demo/README.md#3-zero-config-tasks).

## Run its CI on your own host

You need the Workers Paid plan. No clone, no Docker:

```sh
npm i -g cf effect-ci
cf auth login
ci setup --deploy-from-main
ci push
```

Setup deploys the host, signs you in and adds the Git remote `cloudflare`. The
push runs lint and build on your host, and main moves when they pass.

## Deploy it

Copy the walkthrough's workflow. Its deploy waits for lint and build, then asks you:

```sh
curl -fsSL --create-dirs -o .agents/ci.ts https://raw.githubusercontent.com/ericclemmons/effect-ci/main/examples/demo/tutorial/ci.walkthrough.ts
git add .agents/ci.ts
git commit -m "ci: Ship with approval"
ci push
```

Answer `y`, and the app is live at `https://my-app.<subdomain>.workers.dev`. No
token to copy: `--deploy-from-main` gives each run on main its own, for 30 minutes.
[Step 9](https://github.com/ericclemmons/effect-ci/blob/main/examples/demo/README.md#9-ship-with-a-human-in-the-loop) explains the workflow.

## Remove it

```sh
cf workers delete my-app
ci teardown          # lists what it would delete
ci teardown --yes
```

Teardown keeps the code you pushed. See [Remove the host](../../apps/effect-ci/SELF-HOST.md#remove-the-host).

## What is in it

- [`cloudflare.config.ts`](./cloudflare.config.ts) declares the Worker entrypoint
  and single-page-application assets.
- [`worker/index.ts`](./worker/index.ts) answers `/api/` with `{ "name": "Cloudflare" }`.
- [`src/App.tsx`](./src/App.tsx) calls the API from React.
- [`tsconfig.worker.json`](./tsconfig.worker.json) type-checks the Worker without the DOM.
- [`vite.config.ts`](./vite.config.ts) loads the Cloudflare plugin inside `lazyPlugins`.

> [!IMPORTANT]
> Keep `cloudflare()` inside `lazyPlugins(() => [...])`. `vp lint`, `vp fmt` and
> `vp check` load `vite.config.ts` with the `build` command, and the Cloudflare
> plugin deletes `.cloudflare/output` whenever it is loaded that way. Inside
> `lazyPlugins`, lint skips the plugin, so lint running beside a build keeps
> the build's output.

## Check it

```sh
pnpm install
vp check
vp build
```

`scripts/starter-example.test.ts` runs these from a copy outside the monorepo
and asserts that `vp check` after `vp build` leaves `.cloudflare/output` in place.
