# Examples

Start with [the walkthrough](./demo). Reference explains the SDK and CLI. Guides
cover setup and hosting; Examples lists runnable recipes. The API groups below
link to solutions that use each API. Entries within each group are alphabetical.

Install dependencies once at the repository root with `pnpm install`. Add the
unpublished CLI to your shell from that root:

```sh
export PATH="$PWD/node_modules/.bin:$PATH"
```

Each example starts with `cd examples/...`. The CLI discovers its workflow there.

Start a new app from [the walkthrough's template](./vite-react-cloudflare), or
add Effect CI to [an existing app](./zero-config).

> [!IMPORTANT]
> Existing Cloudflare Vite+ app? Wrap its plugins in `lazyPlugins(() => [...])`
> in `vite.config.ts`. Otherwise `vp lint`, `vp fmt` and `vp check` delete
> `.cloudflare/output`, and lint running beside the build loses its output.
> See [existing apps](./zero-config/README.md#existing-cloudflare-vite-apps).

[Execution evidence](./COVERAGE.md) distinguishes local examples from verified hosted runs.

## CI.action

[API](../packages/ci/ACTION.md)

- [Exports](./exported-actions)
- [Retries](./retry)
- [Rollback](./rollback-compensation)
- [Timeouts](./execution-policy)

## CI.Approval

[API](../packages/ci/APPROVAL.md)

- [GitHub](./hitl-deploy)
- [Slack](./cloudflare-hitl-release)

## CI.Artifact

[API](../packages/ci/ARTIFACT.md)

- [Between jobs](./portable-artifacts)

## CI.check

[API](../packages/ci/CHECK.md)

- [Reuse](./verification-evidence)
- [Agent fan-out: agents lint, CI reuses](./agent-fanout)

## Package managers

Run the install yourself with `workspace.exec("npm ci", { cache: false })`.

- [Apt](./system-package)
- [npm](./node-npm)
- [pnpm](./node-pnpm)
- [Python](./cloudflare-toolchain)

## CI.image

[API](../packages/ci/IMAGE.md)

- [Container image](./custom-container-image)

## CI.secret

[API](../packages/ci/SECRET.md)

- [Redaction](./secure-secrets)

## CI.Source

[API](../packages/ci/SOURCE.md)

- [Artifacts](./artifacts-source)
- [changed](./conditional-deploy)
- [Durable Objects](./durable-object-source)
- [GitHub](./source-providers)
- [GitLab](./gitlab-source)
- [R2](./r2-source)

## CI.Toolchain

[API](../packages/ci/TOOLCHAIN.md)

- [Mise](./mise-toolchain)
- [Node](./node-version)
- [Turbo](./turbo-distributed)
- [Turbo split benchmark](./turbo-split-bench)

## CI.workflow

[API](../packages/ci/WORKFLOW.md)

- [Matrix](./matrix)
- [Optional checks](./optional-checks)
- [Parallel checks](./snapshot-fanout)

## CI.Workspace

[API](../packages/ci/WORKSPACE.md)

- [changed](./deploy-changed-output)
- [checkpoint](./workspace)
- [exec](./local-container)

## Recipes

- [Balance test shards](./timing-aware-splitting)
- [Build a static site](./containerless-site)
- [Cache commands by the files they read](./traced-cache)
- [Cache package downloads](./package-manager-cache)
- [Cache Turborepo tasks](./turborepo-cache)
- [Cache Vite+ tasks](./vite-plus-cache)
- [Call authenticated APIs](./secret-outbound)
- [Choose a runner](./runner-selection)
- [Customize a container](./customize-container)
- [Customize caching](./cache-policy)
- [Fan out checks from a lockfile image](./image-fanout)
- [Use a custom runner image](./custom-runner-image)
- [Deploy a Worker](./workers-deploy)
- [Deploy in order](./ordered-deploy)
- [Deploy with cf OIDC](./oidc-cf)
- [Deploy with Wrangler OIDC](./oidc-wrangler)
- [Format in an isolate](./dynamic-worker-checks)
- [Keep previous attempts](./immutable-attempts)
- [Migrate D1](./d1-migration)
- [Propose a repair](./flue-repair)
- [Publish static assets](./static-assets-source)
- [Release from local checks](./release-flywheel)
- [Rerun affected checks](./dependency-aware-reruns)
- [Resume on Cloudflare](./cloudflare-runner)
- [Review uncertain health](./health-mediated-approval)
- [Roll out with health checks](./health-mediated-release)
- [Run Docker inside CI](./docker-in-docker)
- [Run existing Turbo CI tasks](./turbo-ci)
- [Run GitHub CI on Cloudflare](./github-cloudflare-ci)
- [Run on Blacksmith](./blacksmith)
- [Self-merge safe changes](./small-change)
- [Split tests](./test-splitting)
- [Start a Vite+ React Worker](./vite-react-cloudflare)
- [Supersede checks by inputs](./supersede-by-inputs)
- [Test in an isolate](./dynamic-project-checks)
- [Trigger a deployment hook](./deploy-hook)
- [Use existing package scripts](./zero-config)

Hosted credentials and service setup live in the [host guide](../apps/effect-ci/README.md).

The hosted runner discovers project workflows; basic recipes do not need separate
Workers or deployments. From this repository, select a recipe with
`effect-ci run --remote --workflow examples/node-npm/.cloudflare/ci/workflow.ts`.
The runner checks out the pushed commit and runs that project's workflow in its
workspace. It does not upload local edits or import recipes into the host Worker.
See [remote project selection](../packages/cli/README.md#remote-project-selection).
