# effect-ci

Typed CI workflows you run locally, from coding agents, or on your own
Cloudflare-hosted Effect CI.

```sh
npm i -g cf effect-ci
ci list                         # package.json scripts / Vite+ tasks become actions
ci run build
ci plan deploy    # "npm run build && cf deploy" is two steps: build, then deploy
ci plan build     # in a Turborepo, its own tasks: web#build waits for core#build
npm i -D effect-ci        # for the SDK, when you write a workflow
```

Authored workflows import the SDK from this package. `CI.workspace` is the
checkout with dependencies installed, once per run:

```ts
// .agents/ci.ts
import * as CI from "effect-ci"

export const build = CI.step("build", function* () {
  const workspace = yield* CI.workspace
  return yield* workspace.exec("pnpm build")
})

export default CI.on(["Push", "MergeQueue"], build)
```

## Remote host

```sh
ci login https://effect-ci-my-app.<you>.workers.dev   # cf access login; remembers the host
ci push                                               # push HEAD to Cloudflare Artifacts and follow the run
```

The host comes from `EFFECT_CI_REMOTE_URL` (shell, `.env`, `.env.local`), then
the project's own Git remote (`origin` or `cloudflare`), then the host saved by `effect-ci login` (`~/.config/effect-ci/config.json`).
`login` uses the [`cf` CLI](https://www.npmjs.com/package/cf) (`cf access login`
/ `cf access token`) and falls back to `cloudflared` when `cf` is not installed.

Agents skip the browser with an Access service token:

```sh
CF_ACCESS_CLIENT_ID=… CF_ACCESS_CLIENT_SECRET=… ci push --format=json
```

Requires Node.js 22.19 or newer.
