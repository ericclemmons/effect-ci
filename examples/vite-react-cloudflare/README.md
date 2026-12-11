# Start from a Vite+ React Worker

The app [the walkthrough](https://github.com/ericclemmons/effect-ci/blob/main/examples/demo/README.md) starts from:
a Vite+ React starter, a Worker API under `/api/`, `cloudflare.config.ts` instead
of a Wrangler configuration, TypeScript 7.1, and `effect-ci` as a dev dependency
for the workflow you write later. It lints, type-checks and builds clean.

## Scaffold it

```sh
pnpx tiged ericclemmons/effect-ci/examples/vite-react-cloudflare my-app
cd my-app
pnpm install
git init --initial-branch=main
git add .
git commit -m "feat: Create the app"
```

Then continue the walkthrough at [step 2](https://github.com/ericclemmons/effect-ci/blob/main/examples/demo/README.md#2-see-your-ci-before-it-runs).

## Run its CI on your own host

Deploy an Effect CI host to your Cloudflare account (no clone, no Docker), then
push the app to it:

```sh
cf auth login
pnpx --config.minimum-release-age-exclude=effect-ci effect-ci@latest setup   # prints the host URL
pnpm effect-ci login https://effect-ci.<subdomain>.workers.dev
pnpm effect-ci push             # lint and build run in a container on your host
```

To deploy after you approve it, see [step 5](https://github.com/ericclemmons/effect-ci/blob/main/examples/demo/README.md#5-ship-with-a-human-in-the-loop).
To delete the host, see [Remove the host](../../apps/effect-ci/SELF-HOST.md#remove-the-host).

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
