# Effect CI

> **Prototype.** I'm using this to try out CI ideas.

[Walkthrough](./examples/demo/README.md) · [Ecosystem](./examples/ECOSYSTEM.md) ·
[Examples](./examples/README.md) · [Reference](./packages/ci/README.md)

## Features

| Feature | Try it |
| --- | --- |
| ✅ Existing package scripts | [Run without a workflow](./examples/zero-config) |
| ✅ Human and agent output | [Text, JSON, and Mermaid](./examples/demo/README.md#2-see-your-ci-before-it-runs) |
| ✅ Local and remote execution | [Choose where checks run](./examples/demo/README.md#4-run-it-on-your-cloudflare) |
| ✅ Self-host in your Cloudflare account | [One command, behind Access](./apps/effect-ci/SELF-HOST.md) |
| ✅ Task caching | [Vite+](./examples/vite-plus-cache) · [Turborepo](./examples/turborepo-cache) |
| ✅ Signed check reuse | [Reuse verified checks](./examples/verification-evidence) |
| ✅ Shared prerequisites and parallel work | [Exported actions](./examples/exported-actions) · [Isolated fan-out](./examples/snapshot-fanout) |
| ✅ GitHub checks | [GitHub](./examples/GITHUB.md) |
| ✅ Change-aware approval | [Approve safe changes](./examples/small-change) |
| ✅ Credentials outside workloads | [Outbound authentication](./examples/secret-outbound) · [OIDC](./examples/oidc-cf) |
| ✅ Previews and controlled releases | [Release recipes](./examples/README.md#control-failures-and-releases) |
| ✅ Repair experiments | [Propose a fix](./examples/flue-repair) |

## Try it locally

Node 24.11+ or 26+ and Git. In any project:

```sh
pnpx effect-ci list           # package.json scripts and Vite+ tasks become actions
pnpx effect-ci run build
```

To write a workflow, add the SDK (`pnpm add -D effect-ci`) and default-export a
`CI.workflow` from `.agents/ci.ts`: `import * as CI from "effect-ci"`. Helpers can
live anywhere, such as `.agents/ci/actions.ts`. Once installed, `pnpx effect-ci`
runs your project's copy.

## Run CI on your own Cloudflare host

One command deploys a host to your Cloudflare account, behind Cloudflare Access
([self-hosting](./apps/effect-ci/SELF-HOST.md)). No clone, no Docker:

```sh
cf auth login
pnpx --config.minimum-release-age-exclude=effect-ci effect-ci@latest setup   # prints the host URL
pnpx effect-ci login https://effect-ci.<subdomain>.workers.dev
pnpx effect-ci push             # in your app's Git repository
```

Rerun setup to update the host. See the self-hosting guide for backups and teardown.
pnpm skips releases younger than a day; the flag lets setup deploy the newest one.

[Start the walkthrough](./examples/demo/README.md). No accounts needed for the local steps.
Starting fresh? Scaffold [the walkthrough's app](./examples/vite-react-cloudflare/README.md):

```sh
pnpx tiged ericclemmons/effect-ci/examples/vite-react-cloudflare my-app
```

Already have an app? [Run its package scripts](./examples/zero-config/README.md) without a workflow.

> [!IMPORTANT]
> Existing Cloudflare Vite+ app? Wrap its plugins in `lazyPlugins(() => [...])`
> in `vite.config.ts`. Otherwise `vp lint`, `vp fmt` and `vp check` delete
> `.cloudflare/output`, and lint running beside the build loses its output.
> See [existing apps](./examples/zero-config/README.md#existing-cloudflare-vite-apps).

## Guides

[GitHub](./examples/GITHUB.md) · [Self-hosting](./apps/effect-ci/SELF-HOST.md) · [Demo host](./apps/effect-ci/DEMO-HOST.md) ·
[Ecosystem](./examples/ECOSYSTEM.md) · [Execution evidence](./examples/COVERAGE.md)

## Reference

[CLI](./packages/cli/README.md) · [SDK](./packages/ci/README.md)

## Development

[Repository wiring](./apps/docs/LABORATORY.md) · [Documentation authoring](./apps/docs/README.md) · [Effect validation](./scripts/README.md)
