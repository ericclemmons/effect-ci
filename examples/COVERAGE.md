# Execution evidence

## Recipes by feature

Choose a goal below or [compare the workflows side by side](./FEATURES.md).
Tasks that use the same example share its run results.

Every row links an example with a runnable GitHub Actions or Effect CI workflow
(`.github/workflows/*.yml`, `.agents/ci.ts`, `.agents/ci/*.ts` or `src/workflow.ts`); the docs
build fails on a row without one. Planned work without an example has no row.

Rows marked for conventional GitHub Actions include comparison YAML alongside the
portable Effect CI version. ✅ means end-to-end execution in that actual environment;
local `cf dev` counts as Effect CI (local), not Effect CI on Cloudflare. 🔜 means unverified roadmap coverage,
not necessarily missing code; — means the execution model is irrelevant. Moving a
recipe into a group does not change its verification status.

`· containerless` is a capability label in the **Effect CI on Cloudflare** column,
not another execution environment. `✅ · containerless` means the entire recorded
recipe ran without a Container; `🔜 · containerless` is a planned containerless
path, not verified support. An unlabeled cell is not a claim that a container is
required. Source ingestion, checks/builds, and deployment must each be classified;
a DO-backed source ingredient alone does not make the downstream pipeline containerless.

<a id="toolchains-and-container-images"></a>

### Set up your toolchain

| Recipe | What you can do | GitHub Actions | Effect CI (local) | Effect CI on GitHub Actions | Effect CI on Cloudflare |
| --- | --- | :---: | :---: | :---: | :---: |
| [Run CI with your project’s Node.js version](./node-version) | Read the Node.js version from your project so local and hosted builds use the same runtime. | ✅ | ✅ | ✅ | ✅ |
| [Run Node.js and Python versions set in Mise](./mise-toolchain) | Pin both runtimes in mise.toml so a mixed project needs only one version file. | ✅ | ✅ | ✅ | ✅ |
| [Add system tools to your CI image](./system-package) | Install ImageMagick in the image so every job can process images from the start. | ✅ | ✅ | ✅ | ✅ |
| [Run Python builds on Cloudflare](./cloudflare-toolchain) | Package a Python library with pinned build tools so each build uses the same versions. | ✅ | ✅ | ✅ | ✅ |
| [Give one workflow its own Dockerfile](./customize-container) | Add Bun to one workflow without changing the tools other workflows use. | ✅ | ✅ | ✅ | 🔜 |
| [Preinstall tools for every CI run](./custom-runner-image) | Build shared tools into the runner image so jobs start without installing them again. | — | ✅ | — | ✅ |

<a id="author-a-workflow"></a><a id="checkout-and-build-artifacts"></a><a id="runners-and-execution-tiers"></a>

### Run and test

| Recipe | What you can do | GitHub Actions | Effect CI (local) | Effect CI on GitHub Actions | Effect CI on Cloudflare |
| --- | --- | :---: | :---: | :---: | :---: |
| [Run shell commands](./local-container#define-the-actions) | Use workspace.exec to check that the runner is on Linux before relying on Linux tools. | ✅ | ✅ | ✅ | — |
| [Run package manager scripts](./zero-config#start-with-your-package-scripts) | npm, pnpm and Bun scripts become actions automatically. GitHub Actions uses explicit setup and run steps. | ✅ | ✅ | ✅ | ✅ |
| [Run package scripts without writing a workflow](./zero-config) | Choose test and build by name to run them together with one shared install. | ✅ | ✅ | ✅ | ✅ |
| [Test and build an npm project](./node-npm) | Install from the lockfile, lint, test and build with the same npm commands locally and in CI. | ✅ | ✅ | ✅ | ✅ |
| [Test and build a pnpm project](./node-pnpm) | Run your pnpm scripts in order so required checks pass before the build starts. | ✅ | ✅ | ✅ | ✅ |
| [Check a React app locally before you push](./demo) | Catch errors in your working copy before anyone else pulls the change. | ✅ | ✅ | ✅ | — |
| [Run one check from the terminal](./exported-actions) | Select one check by name to debug it without running the whole workflow. | ✅ | ✅ | ✅ | ✅ |
| [Run CI locally without installing its tools](./local-container) | Use a Docker container to match the CI environment without changing your machine. | ✅ | ✅ | ✅ | — |
| [Test every combination of locale and currency](./matrix) | Try each currency in each locale to catch formatting errors specific to one pairing. | ✅ | ✅ | ✅ | ✅ |
| [Build and run your app’s Docker image in CI](./docker-in-docker) | Build your Dockerfile and start the image to catch problems before shipping it. | — | ✅ | — | 🔜 |
| [Use one job’s build output in another job](./portable-artifacts) | Save the files a build produces so a later job can use them without rebuilding. | ✅ | ✅ | ✅ | ✅ |
| [Restore workspace files after a temporary edit](./workspace) | Save a copy before a check edits files so you can return to the original contents. | 🔜 | 🔜 | 🔜 | 🔜 |
| [Run GitHub checks on Cloudflare](./github-cloudflare-ci) ([deploy service](../apps/effect-ci)) | Keep code and check results on GitHub while Cloudflare runs the build. | — | — | — | ✅ |
| [Switch between GitHub and self-hosted runners](./runner-selection) | Change where a job runs without rewriting its checks. | ✅ | ✅ | ✅ | — |
| [Run your GitHub Actions jobs on Blacksmith](./blacksmith) | Select a Blacksmith runner in GitHub Actions and keep the workflow you use locally. | 🔜 | ✅ | 🔜 | — |
| [Switch between local files and a Git commit](./source-providers) | Reproduce a failure at a specific revision, then try the fix in your working copy. | — | ✅ | — | — |
| [Run CI on a specific GitLab commit](./gitlab-source) | Check out a public repository by commit ID so later pushes cannot change what you test. | — | ✅ | ✅ | ✅ |
| [Run CI on files from a private R2 bucket](./r2-source) | Let the host read the files so the job never needs your bucket credentials. | — | ✅ | ✅ | ✅ |
| [Build a Git commit stored in Cloudflare Artifacts](./artifacts-source) | Read a private repository through the host so the build needs no Git credentials. | — | ✅ | ✅ | ✅ |
| [Reuse a fixed set of files from a Durable Object](./durable-object-source) | Save a snapshot of the inputs so you can repeat a check against the same files. | — | ✅ | ✅ | ✅ |
| [Format code in a Cloudflare Worker](./dynamic-worker-checks) | Run the formatter without starting a container for a small code change. | ✅ | ✅ | ✅ | ✅ · containerless |
| [Test an untrusted HTTP handler in isolation](./dynamic-project-checks) | Send a request to project code without giving it access to the CI host. | — | ✅ | — | ✅ · containerless |
| [Run all Turborepo tasks in one workspace](./turbo-ci) | Keep your existing CI script and let Turborepo schedule tasks on one machine. | 🔜 | 🔜 | 🔜 | 🔜 |

<a id="caching-reruns-and-verification"></a>

### Speed up CI

| Recipe | What you can do | GitHub Actions | Effect CI (local) | Effect CI on GitHub Actions | Effect CI on Cloudflare |
| --- | --- | :---: | :---: | :---: | :---: |
| [Reuse downloaded packages across runs](./package-manager-cache) | Keep package downloads between installs so the next run fetches only what it needs. | ✅ | ✅ | ✅ | ✅ |
| [Install once and run checks in parallel](./snapshot-fanout) | Give each check its own copy of the installed project so checks can start together. | ✅ | ✅ | ✅ | ✅ |
| [Run parallel checks with dependencies preinstalled](./image-fanout) | Put the lockfile’s packages in a shared image so new containers skip the install. | — | — | — | ✅ |
| [Run one test suite across several jobs](./test-splitting) | Divide tests among parallel jobs to finish sooner without running any test twice. | ✅ | ✅ | ✅ | ✅ |
| [Balance parallel jobs using past test times](./timing-aware-splitting) | Spread slow tests across jobs so one job doesn’t hold up the rest. | ✅ | ✅ | ✅ | ✅ |
| [Run each Turborepo task as a separate CI job](./turbo-distributed) | Build a shared library first, then let independent apps build at the same time. | — | ✅ | ✅ | 🔜 |
| [Compare Turborepo build times with one or many containers](./turbo-split-bench) | Time the same project with empty caches to see whether splitting tasks pays off. | 🔜 | 🔜 | 🔜 | 🔜 |
| [Reuse command results when files they read haven’t changed](./traced-cache) | Track file reads automatically so you don’t have to list every input by hand. | — | ✅ | 🔜 | 🔜 |
| [Reuse Vite+ build output across runs](./vite-plus-cache) | Let Vite+ track inputs and restore matching output without a list of file patterns. | ✅ | ✅ | ✅ | ✅ |
| [Reuse Turborepo task results across runs](./turborepo-cache) | Keep the task cache between builds so Turbo can skip work it already did. | ✅ | ✅ | ✅ | ✅ |
| [Choose which folders CI caches or turn caching off](./cache-policy) | Save custom cache paths or disable transfers when copying files costs more than rebuilding. | ✅ | ✅ | ✅ | ✅ |
| [Skip checks that already passed for this commit](./verification-evidence) | Verify a saved result for the exact inputs so CI can trust a check you already ran. | ✅ | ✅ | ✅ | 🔜 |
| [Rerun a failed check and the jobs that depend on it](./dependency-aware-reruns) | Retry only the work affected by a failure so unrelated successes still count. | ✅ | ✅ | ✅ | 🔜 |
| [Keep unaffected checks running after a push](./supersede-by-inputs) | Cancel checks with outdated inputs and use the remaining results for the new commit. | — | ✅ | 🔜 | 🔜 |
| [Retry failed steps without losing the original run](./immutable-attempts) | Compare the retry with the original failure while reusing steps that passed. | ✅ | ✅ | ✅ | 🔜 |
| [Resume a Cloudflare build from a saved step](./cloudflare-runner) | Restore the files from a completed step instead of starting the build from scratch. | ✅ | ✅ | ✅ | ✅ |

<a id="control-flow-and-recovery"></a><a id="secrets-and-outbound-authentication"></a>

### Control what runs

| Recipe | What you can do | GitHub Actions | Effect CI (local) | Effect CI on GitHub Actions | Effect CI on Cloudflare |
| --- | --- | :---: | :---: | :---: | :---: |
| [Deploy only on pushes to main](./conditional-deploy) | Check the event and branch so a pull request can’t trigger the production deploy. | ✅ | ✅ | ✅ | ✅ |
| [Choose which events run the whole deploy workflow](./ordered-deploy#condition-the-whole-group) | Apply one event rule to the build and both deploys so they run or skip together. | ✅ | ✅ | ✅ | ✅ |
| [Skip a deploy when the built files are unchanged](./deploy-changed-output) | Compare the rebuilt files with the last release so a source edit alone won’t trigger a deploy. | ✅ | ✅ | — | 🔜 |
| [Start CI from a deployment webhook](./deploy-hook) | Let another service start your build and dry-run the deploy through the same workflow. | ✅ | ✅ | ✅ | ✅ |
| [Report formatting issues without blocking CI](./optional-checks) | Make formatting advisory so a style issue won’t block a change that passes lint. | ✅ | ✅ | ✅ | ✅ |
| [Retry a flaky test automatically](./retry) | Give a temporary failure another chance without restarting the whole run. | — | ✅ | ✅ | ✅ |
| [Limit how long a build runs and how often it retries](./execution-policy) | Stop a stalled build and retry failed builds without reinstalling dependencies. | ✅ | ✅ | ✅ | ✅ |
| [Keep secrets out of job logs and containers](./secure-secrets) | Name the credential a job needs without putting its value in the command or its output. | ✅ | ✅ | ✅ | ✅ |
| [Call a private API without giving the job a token](./secret-outbound) | Have the host authenticate a request so the job gets the response without the credential. | — | ✅ | — | ✅ |

<a id="hosted-ci-notifications-and-approvals"></a><a id="deployment-and-progressive-release"></a>

### Ship safely

| Recipe | What you can do | GitHub Actions | Effect CI (local) | Effect CI on GitHub Actions | Effect CI on Cloudflare |
| --- | --- | :---: | :---: | :---: | :---: |
| [Test and deploy a Cloudflare Worker](./workers-deploy) | Test and build first, then dry-run the deploy to check the package without publishing it. | ✅ | ✅ | ✅ | 🔜 |
| [Build and serve a static site in a Worker](./containerless-site) | Build a small interactive site and serve its files without starting a container. | — | ✅ | — | — |
| [Deploy the backend before the frontend](./ordered-deploy) | Wait for the API to deploy so the new interface can use it as soon as it ships. | ✅ | ✅ | ✅ | ✅ |
| [Update your D1 database before deploying a Worker](./d1-migration) | Apply the schema change first so the Worker has the tables it needs. | ✅ | ✅ | ✅ | 🔜 |
| [Deploy with cf without storing a Cloudflare token](./oidc-cf) | Give cf a short-lived credential so GitHub Actions needs no saved Cloudflare token. | ✅ | — | — | — |
| [Deploy with Wrangler without storing a Cloudflare token](./oidc-wrangler) | Give Wrangler a short-lived credential so GitHub Actions needs no saved Cloudflare token. | ✅ | — | — | — |
| [Merge your own PR when it meets team rules](./small-change) | Let the GitHub App approve qualifying edits so authors can merge once required checks pass. | — | ✅ | 🔜 | 🔜 |
| [Approve a deploy in GitHub before it ships](./hitl-deploy) | Pause after the build for a GitHub reviewer. The example simulates the deploy. | ✅ | ✅ | ✅ | 🔜 |
| [Approve or reject a release in Slack](./cloudflare-hitl-release) | Decide in Slack whether to proceed. Only approval prints the release command. | — | — | — | ✅ |
| [Release the exact code you checked locally](./release-flywheel) | Verify the local test result and approve the tested module before releasing it. | — | ✅ | — | ✅ |
| [Undo a deploy if a later check fails](./rollback-compensation) | Restore the previous state if a deploy or a later check fails after retries. | ✅ | ✅ | ✅ | ✅ |
| [Undo a D1 migration if deployment fails](./d1-migration#rollback-is-not-filesystem-rewind) | Reverse the database change explicitly because restoring files won’t undo a migration. | 🔜 | ✅ | 🔜 | 🔜 |

## Evidence boundaries

- The demo has no `.agents/ci.ts` workflow, so the Effect CI host does not run
  it and its Cloudflare cell is not applicable here. Its remote runs are recorded
  in [actual runs](../apps/effect-ci/TRUSTED-REMOTE.md).
- Image fan-out's Cloudflare cell is the runs recorded in
  [its README](./image-fanout/README.md), driven by its own Worker. The Effect CI
  host does not run it, so Features shows that cell as not run. Its
  `scripts/local.ts` replays the checks with Docker, not the Effect CI runner, so
  its local cell is not applicable.
- [Artifacts source example](./artifacts-source/README.md)
  includes a private repository-root fixture, revoked upload tokens and anonymous
  Git rejection. It is Artifacts upload/binding proof, not private GitHub remote import.
- Containerless recipes verify bounded formatting, project ESM and static-site
  paths separately. They do not imply full Vite+, native binaries or arbitrary
  lifecycle scripts can run in an isolate. Credentials stay in fixed-target brokers.
- [Flue repair](./flue-repair/README.md) and the demo's
  [HTTP error → verified unmerged PR](../apps/effect-ci/PUBLIC-REPAIR.md) are
  verifier scripts, not workflows, so they have no row. No repair is
  automatically merged or deployed.
- The [containerless site](./containerless-site) runs on its own Worker host
  (`cf workflows instances create`), which provides the `SiteHost` service; it ran
  there without a Container. An Effect CI host has no such service, so its Effect
  CI on Cloudflare cell reads —.
- [Workers Static Assets publishing](./static-assets-source) is a Cloudflare host
  proof with a host-held deploy credential, not a recipe, so it has no row. Its
  workflow sits in `src/ci.ts` so Effect CI hosts do not try to run it.
- Slack's reviewed release proof is not strict healthy automatic progression.
  Uncertain health needs a decision; rejection or timeout restores the prior allocation.
- Setup guides are not verified one-click installers. Use each app's documented
  Access, App and secret setup; do not deploy the whole repository blindly.
