# Discover actions automatically

Already have package scripts? Run them without writing a workflow.

The snippets on this page come from this example's files, which CI runs end to
end.

## Start with your package scripts

Every package script is an action. This project has four:

[`package.json`](./package.json#json=scripts "source")

Vite+ tasks under `run.tasks` in `vite.config.ts` are actions too. The CLI
detects the package manager and shares checkout and installation across the
selected actions.

## Run them

From this example directory:

```sh
effect-ci run test build
effect-ci list
effect-ci plan --format=mermaid
effect-ci run lint
```

Execution requires a name; bare `effect-ci run` reports how to choose one.
`list` and `plan` can inspect all actions without executing them.

The first local `run` creates an empty `.cloudflare/ci/ci.ts` marker when no
workflow exists. `plan` and `list` do not create files.

Add [.cloudflare/ci/workflow.ts](../node-pnpm/.cloudflare/ci/workflow.ts) when you
need custom ordering or parallelism; it replaces script discovery.

## Existing Cloudflare Vite apps

> [!IMPORTANT]
> Wrap your plugins in `lazyPlugins(() => [...])` before running lint and build
> together. `vp lint`, `vp fmt` and `vp check` load `vite.config.ts` with the
> `build` command, and `@cloudflare/vite-plugin` deletes `.cloudflare/output`
> whenever it loads that way. Inside `lazyPlugins`, lint skips the plugin.

```ts title="vite.config.ts"
import { cloudflare } from "@cloudflare/vite-plugin";
import react from "@vitejs/plugin-react";
import { defineConfig, lazyPlugins } from "vite-plus";

export default defineConfig({
  plugins: lazyPlugins(() => [react(), cloudflare()]),
});
```

[The walkthrough's template](../vite-react-cloudflare/README.md) is a complete
example.

### Give this to your agent

<textarea aria-label="Existing Cloudflare Vite app agent prompt" rows="7" readonly spellcheck="false">
Follow this guide: https://effect-ci-docs.ericclemmons.workers.dev/examples/zero-config/
Add Effect CI to this existing Cloudflare + Vite+ app without restructuring it.
In vite.config.ts, move every entry of `plugins` into `plugins: lazyPlugins(() => [...])`, imported from "vite-plus". Keep plugin order and options.
Then run `vp build`, `vp lint` and `vp check`, and confirm `.cloudflare/output` still exists afterwards.
Run `effect-ci list` and `effect-ci run lint build`. Report what ran and anything that failed.
Do not commit, push or deploy unless I ask.
</textarea>

## Cache them

Run `effect-ci run build` twice: the second run replays the cached result. Every
script runs with `vp run --cache`, so Vite+ learns its inputs and outputs from the
files it reads and writes. To opt a script out, define it as a Vite+ task with
`cache: false` in `vite.config.ts`, or pass `--force`.

## Run remotely

For remote script discovery, run
`effect-ci run lint test build --remote --workflow examples/zero-config` from the repository root.
Your configured hosted service discovers scripts inside that project; it needs no
recipe-specific deployment. Remote execution uses the pushed commit and does not
create a local marker.

## Compare with GitHub Actions

In GitHub Actions, each script needs its own step:

[GitHub Actions comparison](./.github/workflows/github.yml#L11-L24 "source")
