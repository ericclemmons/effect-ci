# Self-host Effect CI

Deploy your own Effect CI host into your Cloudflare account with one command,
behind Cloudflare Access. Push any project to it from your machine (or from an
agent) and watch its CI stream back. No GitHub App required. Runs on `main`
can [deploy](#deploy-from-main-with-short-lived-credentials) with a
short-lived Cloudflare token of their own.

```sh tab="npm"
npm i -g cf effect-ci
```

```sh tab="pnpm"
pnpm add -g effect-ci cf --allow-build=workerd --config.minimum-release-age=0
```

```sh
cf auth login
ci setup
```

That deploys the host from npm: no clone, no build, no Docker. In a terminal it
then signs you in (`effect-ci login`), unless your Access session for that host is
still valid. A browser tab opens; if none does, open the link setup prints:

```console
$ ci setup
Effect CI host effect-ci-my-app is deployed at https://effect-ci-my-app.<subdomain>.workers.dev
Agent token: ~/.config/effect-ci/effect-ci-my-app.env
Limit:  20 Containers at once. Each host has its own limit and budget.
Added Git remote cloudflare → https://effect-ci-my-app.<subdomain>.workers.dev/git/my-app.git
Signing in to https://effect-ci-my-app.<subdomain>.workers.dev (ci login)…

Waiting for you to sign in in the browser. If no tab opened, open this link:

https://effect-ci-my-app.<subdomain>.workers.dev/cdn-cgi/access/cli?…

Signed in to https://effect-ci-my-app.<subdomain>.workers.dev. Next: git push (or ci push)

Next:
  git push https://effect-ci-my-app.<subdomain>.workers.dev/git/my-app.git main    # or: ci push

GitHub Actions (examples/github-actions-bridge), in your repository:
  EFFECT_CI_REMOTE_URL     variable  https://effect-ci-my-app.<subdomain>.workers.dev
  CF_ACCESS_CLIENT_ID      secret    from ~/.config/effect-ci/effect-ci-my-app.env
  CF_ACCESS_CLIENT_SECRET  secret    from ~/.config/effect-ci/effect-ci-my-app.env
  gh variable set EFFECT_CI_REMOTE_URL --body https://effect-ci-my-app.<subdomain>.workers.dev
  (. ~/.config/effect-ci/effect-ci-my-app.env && printf %s "$CF_ACCESS_CLIENT_ID") | gh secret set CF_ACCESS_CLIENT_ID
  (. ~/.config/effect-ci/effect-ci-my-app.env && printf %s "$CF_ACCESS_CLIENT_SECRET") | gh secret set CF_ACCESS_CLIENT_SECRET
```

Without a terminal (`CI`, `--format=json`, `--plan`) setup never signs in; it
prints `ci login <url>` as the next step, and `--format=json` adds a
`githubActions` object with the same sources and commands. Secret values are never
printed. Then push from your app:

```sh
ci push        # in your app
```

To update the host, run the install again, then `ci setup`.

The host is one Worker with one container application. Each push runs your
project's checks in a fresh container: its [workflow](../../examples/walkthrough/README.md)
if it has one, otherwise its `check`, `lint`, `test` and `build` scripts.

## Before you start

- A Cloudflare account on the Workers Paid plan (Containers).
- Zero Trust: setup creates the account's Zero Trust organization if it has none,
  and leaves an existing one as it is.
- Node 22.19+ and Git. No Docker: runs use the Cloudflare-managed
  `cloudflare/debian-trixie` image, so setup builds and pushes no image.
- The [`cf` CLI](https://developers.cloudflare.com/cf/get-started/#install-cf), installed above and
  signed in with `cf auth login`.

## Deploy the host

```sh
cf auth login
cd my-app
ci setup                         # this project's own host: effect-ci-my-app
```

Each project gets a host of its own, named after its Git remote `origin`, or its
folder. Setup adds the host as the project's `cloudflare` remote, so `ci push`,
`ci setup` and `ci teardown` in that project always mean that host. Each host has its
own limit on Containers at once (20), so several busy hosts can cost several times
as much.

To put several projects on one host, name it:

```sh
ci setup --name effect-ci-team
```

If another project already uses the name, setup stops and says so.

On a clone of a project that has a host, sign in to that host instead of setting one
up. `ci setup` there stops and says the same:

```sh
ci login https://effect-ci-my-app.<subdomain>.workers.dev   # adds the cloudflare remote
ci push
```

`ci push` in a project without a host stops: it never uses another project's.

Setup uses your `cf` login: no API token to create, nothing else to configure.
If you are not logged in, it stops and asks you to run `cf auth login`. With
`CLOUDFLARE_API_TOKEN` set, it uses that token instead. The login needs the
permissions for the resources setup manages; setup does not broaden its scopes.

Setup creates no user API tokens unless you pass `--deploy-from-main` (see
[deploy from main](#deploy-from-main-with-short-lived-credentials)); without it, runs
get no deploy credentials. It creates one account API token, `effect-ci <host> containers`,
with only Workers Containers Write: the host builds `CI.image`s and deletes stale
Container snapshots with it. The flag needs the login to create
user API tokens. `cf auth login` asks for that scope
(`user-api-tokens.write`) by default. A login from an older `cf` may lack it;
setup then stops before deploying anything:

```console
$ ci setup --deploy-from-main
Setup creates the host's API tokens, and your cf login can't (it lacks the user-api-tokens.write scope). Log in again with cf's default scopes, which include it, then rerun setup:
  cf auth login --force
```

`cf auth scopes --filter user-api-tokens` shows whether your login has it.
With `CLOUDFLARE_API_TOKEN`, give the token the user permission API Tokens Write.

Rerun the same command to update the host: setup updates the resources it
created before, in place. `--plan` lists the changes without deploying.
Setup never takes over what it didn't make: when something else already has one
of the host's names, it stops before any change and lists it. Its record is the
only proof of what is the host's, and a name is no proof. The Worker is the host's
when it was deployed with the Access application in the record, or has the
Cloudflare id there. The bucket, Workflows and images follow from that Worker or
their own ids. When one thing isn't shown to be the host's, setup and teardown
stop and list it, and change nothing.

Setup records what it deployed under `~/.config/effect-ci/` and encrypts the
secret values in that record with a key it generates on the first deployment
(`alchemy-state-passphrase`). Back up that directory to update the host from
another machine. It does not belong in Git.

The npm package carries the host's prebuilt Worker. Setup manages the Worker,
Workflows, container, Artifacts binding, Access, service tokens, receipt key and
optional token issuer, with [Alchemy](https://alchemy.run) as its
infrastructure engine.

[Host infrastructure](./infrastructure.ts#symbol=hostStack "source")

[Repository stack](./alchemy.run.ts "source")

[Reusable Cloudflare providers](../../packages/alchemy-cloudflare/README.md)

The Access application allows the members of your Cloudflare account, [the people you
name](#who-may-sign-in) and the service token. The Worker reads the authenticated identity from
[`ctx.access`](https://developers.cloudflare.com/workers/configuration/cloudflare-access/#read-authenticated-user-identity-with-ctxaccess)
and refuses every request Access did not authenticate, so deleting the Access
application closes the host rather than opening it.

The service token's client ID and secret are written to
`~/.config/effect-ci/<worker>.env` (mode 600). They are never printed.

Working on Effect CI itself? `pnpm run deploy` in `apps/effect-ci` of a clone
deploys the same stack ([`alchemy.run.ts`](./alchemy.run.ts "source")) with the
Worker built from source, so your changes and `EFFECT_CI_DOCKERFILE` apply. It
uses the same `cf` login and state. Configure source deployments through the
environment; `--name` and the other flags belong to `ci setup`.
For another host name, set `EFFECT_CI_WORKER_NAME` and pass the same name as `--stage`.

### Settings

All settings are optional. Flags win over the environment. `ci setup --help`
lists them. A setting you don't pass keeps the host's current value, on a rerun and
when the host [deploys itself](#deploy-from-main-with-short-lived-credentials); a new host gets the default.

An older version never replaces a newer host by accident:

```console
$ ci setup
Host effect-ci runs version 0.1.200, and this CLI is the older 0.1.95. Nothing was changed.
Run this instead, with the same flags:
  npm i -g effect-ci && ci setup
To roll back on purpose, add --allow-older.
```

For a [deploy from source](#deploy-from-main-with-short-lived-credentials), `EFFECT_CI_ALLOW_OLDER=1` does the same.

#### Who may sign in

| | |
| --- | --- |
| A new host | `ci setup`: every member of the Cloudflare account, whatever their role, and you |
| A teammate | [Add them to the account](https://developers.cloudflare.com/fundamentals/manage-members/manage/) |
| Someone outside it | `ci setup --email them@example.com`: they sign in with a code by email |
| Only people you name | `ci setup --no-members --email you@example.com` |
| A host set up with a list of emails | keeps it, until `ci setup --members` |

```console
$ ci setup --email them@example.com
them@example.com can't sign in yet: that needs the One-time PIN login, which emails a code.
Add it to this Cloudflare account? Its other Access applications that don't choose their logins will offer it too. [y/N] y
Added the One-time PIN login, which emails a code, to this account.
Who may sign in to effect-ci is now: every member of this Cloudflare account, them@example.com, you@example.com; added them@example.com
```

Setup asks the same before it adds the Cloudflare login, which members need: on a new host, and on one with a list of
emails when some of them are in the account. Without it, a new host is yours only. `ci teardown` removes neither login.

`--email` names everyone outside the account: repeat it for each. Remove someone, there or in the
Cloudflare dashboard, and they stay out: only these flags change the list. A session they already have ends within 24 hours.

If the Access application has any other rule, such as a domain
or a required approval, setup and deploys stop and change nothing until you undo it or pass `--email`.
To require a security key or other MFA, set it on the application, not on a policy: there it stays.

#### A host whose Worker was deleted

Its settings went with the Worker, so setup stops instead of starting over with defaults:

```console
$ ci setup
Host effect-ci's Worker is gone, and its settings with it. Nothing was changed.
What remains:
  workflow effect-ci
  Access application effect-ci-bypass
  Access application effect-ci
Remove it, then set the host up again with the settings you want (repositories stay):
  ci teardown --yes
  ci setup
```

#### All settings

| Flag | Variable | Default | Meaning |
| --- | --- | --- | --- |
| `--name` | `EFFECT_CI_WORKER_NAME` | `effect-ci` | Worker, Workflow, Access application and Artifacts namespace name |
| `--instance-type` | `EFFECT_CI_INSTANCE_TYPE` | 4 vCPU, 4 GiB, 10 GB | Container size per check: `lite`, `standard-1` … `standard-4` replace the default, `default` goes back to it. See [instance size](#instance-size) |
| `--max-runs` | `EFFECT_CI_MAX_RUNS` | `20` | Runs at once, GitHub Free's concurrent-job limit. Further pushes queue. |
| | `EFFECT_CI_RUN_CONTAINERS` | `20` | Containers one run's checks use at once: each check runs in its own |
| | `EFFECT_CI_MAX_CONTAINERS` | `20` | Check Containers all runs use at once, GitHub Free's 20 concurrent jobs: the most the host bills at a time. A check past it waits for a slot, main's first; one waiting for an approval keeps its own for a minute, then holds none |
| `--deploy-from-main` | `EFFECT_CI_DEPLOY_FROM_MAIN=1` | off | [Deploy credentials](#deploy-from-main-with-short-lived-credentials) for runs on main. `--no-deploy-from-main` turns it off and deletes its tokens |
| `--members`, `--no-members` | | on for a new host | Every member of the Cloudflare account [may sign in](#who-may-sign-in) |
| `--email` | `EFFECT_CI_OPERATOR_EMAILS` | your `cf` login email | [Who else may sign in](#who-may-sign-in) (repeat it). On a host that exists only the flag changes it. The variable alone makes a new host for only the people it names |
| `--budget` | | `10` on a new host | Dollars this host's Containers may cost a month, or `off`. See [budget](#budget) |
| `--image` | `EFFECT_CI_WORKSPACE_IMAGE` | | A digest-pinned image already in your account's registry (`registry.cloudflare.com/<account>/<repo>@sha256:…`) |
| | `EFFECT_CI_DEPENDENCY_IMAGES` | on | `0`: each check installs, instead of starting from an image with the project's [dependencies](#dependencies) |
| | `EFFECT_CI_PROJECT_ROOT` | `.` | Project directory inside each pushed repository |
| | `EFFECT_CI_ARTIFACTS_NAMESPACE` | the Worker name | Cloudflare Artifacts namespace that holds pushed repositories |
| | `EFFECT_CI_DOCKERFILE` | | Your own workspace Dockerfile. Needs Docker and a clone (`pnpm run deploy`) |
| | `CLOUDFLARE_ACCOUNT_ID` | | Required when your login has several accounts |

### Budget

A new host may spend $10 a month on Containers. Setup shows how much is used:

```console
$ ci setup
Budget: $10 a month. At $8 pushes warn; at $10 new ones are refused.
Used:   $1.35 since Dec 4, by this host's Containers (its own estimate, not Cloudflare's bill). Resets Jan 4.
Change: ci setup --budget 25    (or: --budget off)
```

Only `--budget` changes it. Alone, it deploys nothing:

```console
$ ci setup --budget 25
Setting the budget restarts effect-ci: checks running now carry on, or start over.
Budget: $25 a month (was $10 a month). At $20 pushes warn; at $25 new ones are refused.
Used:   $1.35 since Dec 4, by this host's Containers (its own estimate, not Cloudflare's bill). Resets Jan 4.
Change: ci setup --budget 50    (or: --budget off)
Nothing else was changed.
```

Once it is used, new pushes are refused. Checks that started finish, and what
passes still lands and deploys:

```console
$ git push effect-ci feature
remote: effect-ci: ✗ not run: this month's $10 budget is used (the host's own estimate, not Cloudflare's bill). It resets Jan 4.
remote: effect-ci: Change: ci setup --budget 25    (or: --budget off)
 ! [remote rejected] feature -> feature (this month's $10 budget is used)
```

- **An estimate.** The host counts its own Containers' time, CPU, memory and disk at
  Cloudflare's [list prices](https://developers.cloudflare.com/containers/pricing/), without
  the plan's included usage. Runs in progress can go past the budget.
- **Containers only.** Workers, Durable Objects, Artifacts and the plan itself are not counted.
  Cloudflare's [budget alerts](https://developers.cloudflare.com/billing/manage/budget-alerts/)
  email you about the whole account's bill, but stop nothing.
- **Your billing month.** Setup reads its first day with your `cf` login. Where it can't, such as with
  an API token that may not read billing, the host counts calendar months and setup says so.
- **A host from before budgets** has none after an update, and refuses nothing until you set one.

### Instance size

Each check of a run gets its own container: 4 vCPU, 4 GiB memory, 10 GB disk.
Background processes end with the check that started them, and an install's end with the install.
That is as many vCPUs as a public GitHub `ubuntu-latest` runner has. Their speed depends on the
machine Cloudflare picks. Memory and disk are billed on what a container is given, used or not.

A step that needs more gets another size provided, as any layer. Around `CI.all([…])` it is for each step in it:

```ts
export const test = CI.step("test", function* () {
  const workspace = yield* install
  return yield* workspace.exec("pnpm test")
}).pipe(Effect.provide(CI.container({ memory: "8 GiB" })))
```

The innermost size counts, from 1 to 12 GiB. Steps that share a container get the largest. A size a host
can't give, such as one ci.ts only comes to after a command, stops the step and says so. A command killed for memory (exit 137), or a container that dies
without a result, fails the check with a message to give it more. The host does
not retry it.

`EFFECT_CI_INSTANCE_TYPE` replaces the default with a named size for every check:
`standard-4` (4 vCPU, 12 GiB, 20 GB) or smaller. The walkthrough starter's lint,
with `lint.jsPlugins`, passes in the default. On `standard-1` (½ vCPU, 4 GiB) an
older Vite+ aborted it (exit 134, `oxc_allocator … fixed_size.rs` panic). See
[Containers pricing](https://developers.cloudflare.com/containers/pricing/).

### Environment and snapshots

The host plans a run in one Container: it checks the commit out, installs, and
asks the project's workflow which checks it has (`effect-ci plan`). It then
starts each check in a Container of its own, from the run's image. Each check
checks the commit out itself and starts with the project's [dependencies](#dependencies),
or installs them. Put what every check needs (tools, a prefetched dependency store) in the image: a `CI.image`
Dockerfile that copies `pnpm-lock.yaml` builds a new image when the lockfile
changes. If a container is lost mid-run, the run fails and you rerun it.

Keep action bodies free of side effects outside `exec`: they also run during
the plan.

### Dependencies

Checks start from an image that holds your project's own install, scripts and all, which the host builds. When nothing that
install read has changed, a check installs nothing. `EFFECT_CI_DEPENDENCY_IMAGES=0` at setup turns it off, `1` on again.

- **When something it read did change** (a lockfile, a `package.json`, a file your `postinstall` reads), the check deletes what
  the image installed, also outside the checkout, and installs afresh, from the downloads in the same image.
- **An install doesn't know which run it is for.** It gets the image's `PATH` and the [constant variables](#variables), like
  every command. Your steps ask for more with `CI.env`.
- **The first push installs.** The commit it lands builds the image in the background, in a run named
  `dependencies-…`. Nothing waits for it.
- **After that:** a landed commit that changes the lockfile or a tool file at the repository's root (`package.json`, `.npmrc`,
  `pnpm-workspace.yaml`, `patches/`, `.node-version`…) builds the next image the same way. The old one serves until then.
- **To build it now:** run `effect-ci setup` in your project. It starts the build from the last landed
  commit, doesn't wait for it, and needs no Docker on your machine.

- **Each check says which it did:** `dependencies: from the project's image, no install`, or
  `dependencies: installing here:` and why.
- **A pass counts in both:** one from an install counts in the image, and the other way round, while what the install
  depends on is the same.
- **Pin a version if the exact one matters to you**, such as `24.20.0` in `.node-version`. With a range, or none, the image
  and an install can have different ones, and a pass counts for both.
- **Only landed commits build images**, only your repository's runs start from them, and the build gets no secrets.
- **These use only the image's downloads, and install in each check:** Yarn 1 to 3's install, Yarn 4's with
  `nodeLinker: pnpm` or a committed `.pnp.cjs`, and one that asks Git for the commit, changes Git's settings (Husky) or changes a committed file
- **These have no image, or get nothing from it, and install in each check:**
  - Bun's install
  - a project in a subdirectory, or without a lockfile
  - an install that needs a credential, or changes a file that was already there outside the checkout (such as `~/.profile`)
  - a `CI.image` that changes with every commit, such as `COPY .` beside your app's source
  - hosts with their own workspace image, or without a Containers token

`effect-ci teardown` deletes the images.

## Push a project

```sh
ci login https://effect-ci-my-app.<subdomain>.workers.dev
cd ~/my-app
ci push
```

If the project's `.agents/ci.ts` imports `effect-ci`, add it as a dev
dependency (`npm i -D effect-ci`) before you push, so lint and
type-checking on the host can resolve it.
Once it is installed, the global `ci` runs that project's copy
(`ci --version -v` says which; `--no-local` opts out). `ci setup` always runs the
global one.

Open the host's URL in a browser (signed in through Access) for its version,
status and these next steps; `Accept: application/json` gets the same as JSON.

The host is the Git remote. The first push creates the repository `my-app` in
the host's Artifacts namespace and adds `cloudflare` → `https://<host>/git/my-app.git`.
Each push streams the commit's run back as `remote:` lines until it finishes.
The default branch moves only to a commit that passed. Any other branch is stored first
and may fail: only `ci push` exits 1 then, not `git push` (see
[Push to your host](../../packages/cli/README.md#push-to-your-host)). A run that
reaches `approval.request(…)` prints the request and the link to its page;
`effect-ci push` also asks in the terminal (see
[Approvals](../../packages/cli/README.md#approvals)).

A new repository protects your project's default branch, whichever branch you push
first. `effect-ci push` asks `origin` for it, else takes your `main` or `master`.
Plain `git push` protects `main`, or `master` when that is what you push. The push
says which. It can't be changed later: push to a new repository name instead.

Plain Git works the same: `effect-ci login` makes itself Git's credential
helper for the host.

```sh
ci login https://effect-ci-my-app.<subdomain>.workers.dev
git clone https://effect-ci-my-app.<subdomain>.workers.dev/git/my-app.git
git push origin main
```

Access skips `/git/*` (setup adds one bypass Access app, `<worker>-bypass`, for `/git` and `/events`, as for the
OIDC and webhook paths). The Worker checks the sign-in itself: a Cloudflare Access
JWT signed by your team with the host app's audience, or the host API token.
Setup pins the team: it reads `https://<team>.cloudflareaccess.com` from Access's
login redirect and stores it as the Worker secret `EFFECT_CI_ACCESS_ISSUER`. A JWT
from any other team, a host without that secret, or an expired token gets a 401.

Cloudflare's security page warns of an "Overprovisioned Access Policy" for `/git` and `/events`.
That's expected: Git and event senders can't use the browser sign-in, so the Worker checks each
request itself: the sign-in above for `/git`, a signature or shared secret for `/events`.

```console
$ curl -si https://effect-ci-my-app.<subdomain>.workers.dev/git/my-app.git/info/refs?service=git-upload-pack
HTTP/2 401
www-authenticate: Basic realm="effect-ci"

effect-ci: sign in to https://effect-ci-my-app.<subdomain>.workers.dev (no credentials). Run: effect-ci login https://effect-ci-my-app.<subdomain>.workers.dev
```

### Browse your repositories

Open `https://effect-ci-my-app.<subdomain>.workers.dev/repos`, behind the same Access
login: the host's repositories, their files, commits, diffs and compare, in the
[Kumo Artifacts block](https://kumo-ui.com/blocks/artifacts/). It only reads:
`/api/artifacts/*` is the read-only proxy from `@cloudflare/artifacts`
(`handleArtifacts`), so there is no create, fork, delete or token button.

Each commit shows its run: Passed, Failed, Running or Waiting in the commit list,
and every check under the commit message, linking to `/runs/<id>`. The page reads
them from `GET /api/checks?repo=<name>&commits=<sha>,<sha>`.

[Repository browser routes](./src/repo-browser.ts#symbol=repoBrowser "source")

[Commit checks](./src/commit-checks.ts#symbol=commitChecks "source")

Opening `/runs/<id>` in a browser shows the run: its status, each check, and a
graph of the checks drawn with [Pele](https://pele.run). Clients that ask for
`application/json` still get the run's JSON. Mermaid files (`.mmd`, `.mermaid`)
show as diagrams in the file view.

### Agents and CI

Use the service token instead of a browser login:

```sh
ci --env-file ~/.config/effect-ci/<worker>.env push --format=json
```

With `--format=json`, a run waiting for approval writes the request and its
approval URL to stderr and keeps waiting; answer it from a signed-in session.

`--env-file` loads host settings for `push`, `merge`, `doctor` and `oidc`. `effect-ci run`
always runs where you invoke it and needs none. The file holds `EFFECT_CI_REMOTE_URL`, `CF_ACCESS_CLIENT_ID` and
`CF_ACCESS_CLIENT_SECRET`; nothing else is needed to push. Plain Git takes the
same variables once the helper is installed:

```sh
set -a; . ~/.config/effect-ci/<worker>.env; set +a
ci login                  # service token: no browser; installs the helper
git push origin my-branch             # the helper trades the service token for an Access JWT
```

### The host reuses its own passes

> [!NOTE]
> This is a prototype: reuse can miss a changed input. Where a wrong reuse would matter,
> run with `--force` or pipe the step through `CI.always`.

The host reuses a step that one of its own runs already passed, with no
configuration, while nothing the step read has changed. The host traces every file
the step reads, and keeps the pass and that list in its own record (a Durable
Object). It compares the list with each new commit before it starts a container, so
a reused step starts none. The record isn't signed: only the host can write to it. Only
`CI.always` steps run every time
([CI.always](../../packages/ci/ALWAYS.md)):

```ts
export const lint = CI.step("lint", function* () {
  const workspace = yield* install;
  return yield* workspace.exec("pnpm lint"); // the package.json "lint" script
});
```

Without a [merge queue](../../packages/ci/WORKFLOW.md#merge-queue), a commit lands first and main's run checks it. There, a check that also
ran on a branch is reused when what it read is the same. One that only ever ran on main runs again when you change something back,
because it may have shipped something.

When a merge queue lands a commit, the default branch's run of it takes the queue's passes:

```
remote: effect-ci: ⚡ lint: reused from 1de112c: same commit
```

The queue runs a check again unless it already passed with the same inputs, on any branch or on main.
With or without a queue, while main hasn't moved, a squash, a rebase or a merge runs no check again that passed on the
branch, except those listed below. When main moved, the commit is rebased, and such a check runs only if main changed something it read.
A deploy on main ships the files the build wrote on the branch or in the queue
([what makes a build run again](../../packages/ci/ALWAYS.md#what-makes-a-build-run-again)).
The price: the project's code runs beside the tracer, so someone who can push could fake a pass on a
branch, and every branch and main would take it, and ship the files of such a build, even when
the commit that faked it is gone from the final diff. Later commits can keep reusing it until
something makes the check run: `--force`, another command, image or dependencies, or a new
effect-ci version.
A branch's pass doesn't count in the queue or on main for a check that uses the event, reads the commit's message
or history, is granted a secret, asks for an approval or waits for one.

When a check does run, Vite+ replays every task whose inputs match one that already ran, on any branch of the
repository, in the same image and on the same Node.js. So a thousand agents share one cache, and each runs only what it changed. A script
that only starts Vite+ tasks (`vp run -r test`) gets this, with no setting:

- Only Vite+'s own `lint`, `fmt`, `check`, `test`, `build` and `pack` are shared. If the script starts anything
  else, such as `tsc` or a deploy, all its tasks run.
- A deploy doesn't belong in a Vite+ plugin or hook: the host takes it for part of the build, and may run it twice or replay it.
- Nothing is shared if one of its tasks lists its own `cache.input` or `cache.output`: Vite+ compares and brings back only
  those files, whatever else the task reads or writes.
- Nothing is shared from a check that is given a variable or secret, waits for an approval, runs Docker, asks Git
  about its files or history, or leaves a file outside the project.
- Tasks that ran run once more after the run, only to be stored. Its Container stops up to 3 minutes later and
  counts for `EFFECT_CI_MAX_CONTAINERS` until then, so a push waits for that only when the host is at that limit.
- Results stay a day. `--force` runs every task.
- Whoever can push can fake a result, as they can fake a pass.

A rollback deploys. Land A, land B, then revert to A's files: A's checks and builds are reused if the queue ran them first, or without a queue, a branch. But the
deploy runs, and so does what comes after it, so B doesn't stay live. On main that goes for every step that
may have shipped something: one with a secret, one the queue didn't check first, and without a queue, one that only ever ran on main.

A check the host can't trace, such as one with a `trace: false` command, counts only for its own commit.
Vite+ works inside a check the host traces, but there it stores no result of its own unless the task
declares its `input` and `output`; a result it already has does replay. For a script Vite+ traces itself, the queue signs a receipt (`EFFECT_CI_RECEIPT_KEY`, which setup makes once), and only main's run of
that same commit reads it.

A pass belongs to the content the check read, not to a commit or a branch. The host keeps each check's
latest results, with the files it read, and every branch of the repository shares them. When a commit has the
same content as one of them, that pass is reused and no container starts, whoever pushed it and whatever was
pushed in between: two agents with the same files share one run, and changing something back
reuses its earlier pass. On main, a check that never ran on a branch or in the queue does run again then.
Only runs on the host count, never a laptop's. When a check ran more than once on the same content, its last result counts. A check that asks Git only for its commit's name is
reused too, and its output keeps the earlier name. It runs on every commit if it reads the
commit's message or history, is granted a secret, asks for an approval or waits for one.

A check that ran a Docker container runs again when any file of the commit changed: the host can't see what the
container read (`docker run -v`, a Compose mount). With a secret or an approval it runs on every commit. One that only builds an image counts what the build was sent.
Known limit: a container that has the whole checkout and reads the commit's message or author from `.git` is still
reused on a commit with the same files.

### Variables

A command, an install and `ci.ts` itself get the image's `PATH`, `HOME` and the same constants on every host:
`CI=true`, `USER=node`, `LOGNAME=node`, `SHELL=/bin/bash`, `LANG=C.UTF-8`, `TZ=UTC`, `TERM=dumb`, and `DO_NOT_TRACK=1` and `ALCHEMY_TELEMETRY_DISABLED=1`, which turn tools' telemetry
off. Everything else a step declares, and a changed value runs only that step again:

```ts
yield* CI.env("EFFECT_CI_HOST_NAME")
yield* CI.optional(CI.env("SENTRY_AUTH_TOKEN")) // runs without it too
yield* workspace.exec("PLAYWRIGHT_BROWSERS_PATH=/ms-playwright pnpm test") // an `ENV` line of your image doesn't reach it
```

Another Container size (`EFFECT_CI_INSTANCE_TYPE`) runs every check again. A task that Vite+ caches gets neither telemetry
setting: set them in the script, or list them in the task's `cache.untrackedEnv`.

A check that a new branch never ran takes a pass from main or from any other branch, landed or not, when the
image, and every file and variable it read, are the same. Checks that ask for an approval or are granted a secret run
on the branch, and their passes never count for another one. Nor does the pass of a check that waits for one of
those: such a check goes by what ran last on its own branch or on main. So a smoke test that comes after the deploy
on main runs there, though it passed on a branch or in the queue, where nothing was deployed. Two branches that run the same check at the same time each run it.

On the default branch, a check that is granted a secret can deploy something, so
two commits that land together take turns: the newer one waits for the older one.
If the newer one passed first, the older one doesn't run: its run shows it as
replaced, with a link to the newer commit's run. Declare a deploy step's credential
(`CI.env`), because that is what makes deploys take turns: a check with no secret
never waits. If two runs of it overlapped, the next commit
runs it again.

Stopping a run, from the dashboard or with `cf`, stops its running commands too, a
deploy included, within about a minute.

A check that is granted a secret also runs again when the secret's value changed, or
the account it deploys to. The host compares hashes made with a key that never
leaves its own storage; no container, log or run page gets one.

A run started by hand (`POST /runs`) is always forced: every check runs, whatever
passed before, and its result replaces the saved one. Rerunning an older commit
ships that commit again.

Only the host's own runs are in its record. `effect-ci run` on a developer's or
agent's machine runs every check there, with its Vite+ cache, and never submits
evidence, so nothing it does can make the host skip a check.

Reads inside `node_modules` are not compared file by file. The lockfile's digest and
the package manager version (`packageManager` or `devEngines.packageManager`) stand
for them. This trusts a frozen-lockfile install of the same lockfile to produce
equivalent dependencies.

## Deploy from main with short-lived credentials

Each run on the default branch gets its own Cloudflare token for `cf deploy`. The token
lasts 30 minutes, can only write Workers in this account, and is revoked when
the run ends. Runs on other branches get no token. You never copy a token.

1. Run `ci setup --deploy-from-main`. Setup creates the token
   issuer, a user API token named `effect-ci <host> issuer` that may create API
   tokens, with your `cf` login. It keeps the issuer value in its encrypted record
   and reuses it on redeploy; there is no implicit rotation. Later setups keep both
   tokens without the flag; `--no-deploy-from-main` deletes them.
2. Gate the deploy in your `.agents/ci.ts`:

   ```ts
   const deploy = CI.step("deploy", function* () {
     const workspace = yield* build;
     yield* CI.env("CLOUDFLARE_API_TOKEN"); // granted only on main
     return yield* workspace.exec("pnpm exec cf deploy");
   });

   export default CI.on({
     Push: function* ({ branch }) {
       yield* lint;
       if (branch === "main") return yield* deploy;
     },
     MergeQueue: lint,
   });
   ```

   Every pushed run sees the push as `CI.WorkflowEvent`: event `push` and
   `ref` `refs/heads/<branch>`. `effect-ci plan` lists `CLOUDFLARE_API_TOKEN`
   under the deploy step's secrets. On a host set up without `--deploy-from-main`, the
   step fails with `Missing required secret: CLOUDFLARE_API_TOKEN`.

How it works: on a run for a deploy ref, the Workflow uses the issuer to create
a user token named `effect-ci run <run id>`, just before the project's workflow
command starts. The token never enters the container: that command gets the
placeholder `effect-ci-outbound-proxy` as `CLOUDFLARE_API_TOKEN` (and the real
`CLOUDFLARE_ACCOUNT_ID`), and the host adds the real token to the command's HTTPS
requests to api.cloudflare.com and registry.cloudflare.com, for that account only.
cf and Docker work unchanged; the container trusts the host's interception
certificate. An image build's registry push login is held the same way. The host
lists `CLOUDFLARE_API_TOKEN` in `EFFECT_CI_ENV`,
so the CLI keeps the token from every command except those after
`CI.env("CLOUDFLARE_API_TOKEN")` in the same step. Checkout and install never see it. After the run,
whether it passed or failed, the Workflow step `revoke deploy credentials`
deletes every token with that name. Output that contains the token value is
redacted.

| Variable (at setup) | Default | Meaning |
| --- | --- | --- |
| `EFFECT_CI_DEPLOY_REFS` | each repository's default branch | Space-separated refs whose runs get a token, of those the host lands on |
| `EFFECT_CI_DEPLOY_PERMISSIONS` | `Workers Scripts Write` | Comma-separated Cloudflare permission groups for each run's token |

The workflow code itself can read the token with `CI.secret`. Only list a
deploy ref if you trust its code. To stop runs from getting
a token, set `EFFECT_CI_DEPLOY_REFS` to a ref nobody pushes and rerun setup.

## Deploy from CI

The host can deploy itself: a `deploy host` step in your project's
`.agents/ci.ts` runs `alchemy deploy` on each commit the host lands on main
(this repository's [`.agents/ci.ts`](../../.agents/ci.ts) does). Like any step,
it can be reused when its traced inputs are unchanged. Set it up once with one deploy from
a workstation logged in with `cf`:

```sh
cd apps/effect-ci
EFFECT_CI_SELF_DEPLOY=1 EFFECT_CI_STATE_STORE=cloudflare CLOUDFLARE_ACCOUNT_ID=<account> \
  EFFECT_CI_WORKER_NAME=<stage> pnpm exec alchemy deploy --stage <stage> --yes
```

`EFFECT_CI_SELF_DEPLOY=1` implies `EFFECT_CI_DEPLOY_FROM_MAIN=1` (`setup --deploy-from-main`).
Later setups keep both, from any computer; `--no-deploy-from-main` turns them off. That deploy:

- keeps the deployment state in the account's Cloudflare State Store (Worker
  `alchemy-state-store`), so the host and workstations share it;
- creates the token issuer and a deploy token the issuer mints, scoped to the
  account permissions a host deploy needs;
- stores what the step needs as the host's own secrets (Worker secrets
  `EFFECT_CI_SECRET_HOST_DEPLOY_TOKEN`, `EFFECT_CI_SECRET_HOST_TOKEN_ISSUER`,
  and `EFFECT_CI_SECRET_HOST_OPERATOR_EMAILS`), which the step reads as `HOST_*`.
  Where to deploy isn't secret: a step that asks gets the host's name and account,
  `CI.env("EFFECT_CI_HOST_NAME")` and `CI.env("EFFECT_CI_DEPLOY_ACCOUNT_ID")`.

To deploy from GitHub Actions instead, add `EFFECT_CI_GITHUB_REPOSITORY=<owner/repo>`
and `GITHUB_TOKEN=$(gh auth token)`: the deploy writes the job's secrets into the
GitHub environment named after the stage (`EFFECT_CI_HOST_DEPLOY_TOKEN`,
`EFFECT_CI_TOKEN_ISSUER`, `EFFECT_CI_OPERATOR_EMAILS`, `CF_ACCESS_CLIENT_ID` and
`CF_ACCESS_CLIENT_SECRET`), and the job deploys with them.

The host gives `HOST_*` secrets only to runs of commits it landed on its default
branch: a branch's workflow that asks for one gets nothing. The step deploys
with the same variables, so each of its deploys stores them again.

A deploy restarts the host, and with it the run that deploys it. The run starts
the step again, and that deploy finds nothing left to change. The step asks for
an image with Docker Engine (`CI.image`), so a changed `CI.image` Dockerfile is
built and deployed from the host too.

## Secrets

Like a GitHub repository secret, set each one once, and say where it may go. No deploy is needed:

```sh
ci secrets set API_TOKEN --host api.example.com   # asks for the value, or: < token.txt
ci secrets                                        # each name and its hosts, never a value
ci secrets remove API_TOKEN
```

A step that asks for it, with `CI.env("API_TOKEN")`, gets a placeholder. The value never enters the container:

| The step sends the placeholder | What arrives |
| --- | --- |
| to `api.example.com` over HTTPS, in any header or in the address | The real value |
| to `api.example.com`, in a body | The placeholder: a service may keep a body and show it to anyone |
| to any other host, after a redirect too | The placeholder |

When it stays a placeholder, the output names the secret and says what to do. A deploy to Cloudflare's Workers or Pages that would
upload one is stopped, and the step fails:

- **A secret of the Worker** is set once on the Worker, not in CI. Take it out of the deploy, then run
  `cf workers secrets update SENTRY_DSN --worker my-app`. A deploy keeps it. With Alchemy, deploy once without it first: that deploy
  deletes a secret an earlier one uploaded.
- **A value for the browser** isn't a secret: put it in a file of the project, such as `.env.production`, or write it in the command.
- **Not seen:** another cloud, a container image, a compressed file, a file Cloudflare already has, and a value the build changed first.
- `cf` tries a page file five more times before it stops, about 30 seconds.

Good to know:

- A step that writes the placeholder to a file passes, and the push names the file and the secret. An `.npmrc` works like that.
- For a webhook, only the secret part is the secret: write `https://discord.com/api/webhooks/123/$DISCORD_TOKEN` and set `DISCORD_TOKEN`.
- It works over HTTPS only. For a database, use its HTTP API if it has one: a password in a direct connection isn't filled in.
- A new value reaches runs that start a few seconds later. To run the steps that use it now: `git commit --allow-empty -m "Rotate API_TOKEN" && ci push`.
- Secrets belong to the host: every project on it can use them. Someone who can push a branch can make some services show a token.
- There is no automatic `GITHUB_TOKEN`: `ci secrets set GITHUB_TOKEN --host api.github.com --host github.com`.

The host also hides every value it holds in a step's output, for a service that answers with it. It matches the whole
value, not a part of one.

Setup leaves the host Worker's traces off. If you turn them on in Cloudflare's
dashboard, they show the full address of every request the host makes, with any secret that is part of one.

Two more Worker secrets are for the host itself, not for steps. Setup keeps them:

| Worker secret | What it is for |
| --- | --- |
| `EFFECT_CI_EVENTS_SECRET` | Signs `POST /events/<repo>`, and is the Cloudflare Notifications webhook secret for `POST /events/<repo>/cloudflare` (Workers alerts). Each runs the landed head's `CI.on` handler for a flag, an alert, a Slack reaction or a webhook ([events](../../examples/event-routing)). Unset: the host takes no events. |
| `EFFECT_CI_OUTBOUND_CREDENTIAL` | Set by `ci setup` when it is in its environment. The host puts it in requests to `http://credential.ci/verify` ([outbound authentication](../../examples/secret-outbound)). |

## Set up Slack

Each question a run asks becomes one message in your channel:

```text
Ship to production?
3 commits since the last deploy
[Review]
shop · main · 99e6ae4
```

**Review** opens the run's page on your host, where a person approves or rejects. The message then says
`Approved by ada@example.com`, wherever the answer came from.

1. [Create a Slack app](https://api.slack.com/apps) **From scratch**. Under **OAuth & Permissions**, add the bot scope
   `chat:write` and install the app.
2. Invite it to the channel: `/invite @your-app`.
3. Give your host the bot token, which starts with `xoxb-`:

   ```sh
   ci secrets set SLACK_BOT_TOKEN --host slack.com
   ```

4. Name the channel in `.agents/ci.ts`:

   ```ts
   import * as Slack from "effect-ci/slack"

   export default CI.workflow("ci", function* () {
     // …
   }).pipe(CI.provide(Slack.layer({ channel: "#deploys" })))
   ```

- Nobody can answer in Slack itself. The run's page asks for a sign-in to your host.
- If Slack takes no message, the run still waits, and the push says why, such as `not_in_channel`.
- The token is for the host: a step that asks for `SLACK_BOT_TOKEN` gets nothing. Only a deploy step whose
  Cloudflare token may change Workers could reach it, like every secret of the host.

## The workspace image

Runs use [`cloudflare/debian-trixie`](https://developers.cloudflare.com/containers/guides/image-management/#use-the-cloudflare-managed-image),
an image Cloudflare manages: Node.js 24.20.0 on Debian trixie slim. Nothing is
built or pushed, so setup needs no Docker.

The first command in each fresh container installs, as root, what the image
lacks: Git, curl, Python 3, jq, ps, ssh, unzip, xz, zip, zstd and libatomic (apt), pnpm, Vite+, Mise (for `CI.Toolchain.node`
and `CI.Toolchain.mise`) and the `effect-ci` CLI at the host's version (npm). Every project command then runs as `node` (uid
1000). The host has no `sudo`: Cloudflare runs containers with `no_new_privs`,
so nothing in a check can become root. Setup runs once: the host then snapshots the provisioned container,
before any checkout, and every later container starts from that snapshot. A new host version (its CLI) or a new week provisions again.
An image that already has the tools skips the setup. To install a system package once instead of in
every run, name a [Dockerfile for the workflow](#an-image-for-one-workflow), as
[Install system tools](../../examples/system-package) does.

### Bring your own image

To preinstall tools or add system packages, build your
own image. [`Dockerfile.workspace`](./Dockerfile.workspace "source") starts
`FROM` the same Node.js trixie image Cloudflare manages:

```dockerfile
FROM node:24.20.0-trixie-slim@sha256:a747ad80c8a161b650d79a6da9c422005b91148b18b8d2c669eb5a0b7c07e600

RUN apt-get update \
  && apt-get install --yes --no-install-recommends git curl ca-certificates python3 postgresql-client \
  && rm -rf /var/lib/apt/lists/*
```

Push it to your account's registry, then point setup at its digest:

```sh
ci setup --image registry.cloudflare.com/<account>/<repo>@sha256:<digest>
```

Or, from a clone, let the repository deployment build it (Docker required) and push it:

```sh
EFFECT_CI_DOCKERFILE=./Dockerfile.workspace pnpm run deploy   # in apps/effect-ci
```
 Keep the default user `root`: the host provisions as root,
then runs project commands as `node`. The Dockerfile can live anywhere;
`EFFECT_CI_DOCKERFILE` is its path.

### An image for one workflow

A workflow that needs more than the host's image, such as Docker Engine or Bun,
names its own Dockerfile, like `runs-on` or a job `container:`:

```ts
function* runImage() {
  yield* CI.image(new URL("./Dockerfile", import.meta.url))
  return yield* actions.runImage
}

export default CI.on(["Push", "MergeQueue"], runImage)
```

The path resolves from the workflow file; a missing Dockerfile fails the plan,
locally too. A run starts only in an image built from its own commit's Dockerfile and what that copies,
in its own repository, so a branch can't choose the image `main` runs in:

| You change | |
|---|---|
| `ci.ts`, or anything the Dockerfile doesn't copy | Same image |
| The Dockerfile, a file or folder it copies, a `.dockerignore` or `.gitattributes` | New image |
| Any file beside a Dockerfile with `COPY .`, `COPY *`, `COPY $FILE` or `RUN --mount=type=bind` | New image |

The build gets only the files it names. If a base image copies files of yours (`ONBUILD`), name them in a `COPY` too.
The image needs Node.js, a `node` user, `root` as its last `USER`, and either `apt-get` or Git, curl and Python 3.
Without them its checks fail, and say what it lacks.
A run starts in the host's image; `CI.image`
stops it at once and the host runs the workflow again, from a fresh checkout,
in the named image. When only a later step asks for it, the checks before that step run first, in the
host's image. An image with `/usr/sbin/dockerd` gets the Docker daemon
after every start, and `node` may use it.

`ci setup` (Docker required) builds the images your project's `.agents/ci.ts` and its imports name. One they no
longer name stays for one more update, so you can roll the host back. Then it goes, from the registry too, unless a
run is in progress. `--plan` lists what goes:

```console
Not needed any more, but kept to roll back to the version before this one: image-8df00dd04e81. The next update removes them.
Not needed any more, but a run in progress may use them: image-8df00dd04e81. A later update removes them.
```

Repositories that share a host keep their own:

```console
Kept on effect-ci, though this repository doesn't declare them: image-8df00dd04e81 (my-app)
```

When a run needs an image the host lacks, such as a pull
request's changed Dockerfile, the run builds it itself, so that pull request
runs in its own image:

```console
$ effect-ci push        # a commit that changed .agents/ci/Dockerfile
#10 [stage-0 4/4] COPY greeting.txt /etc/effect-ci-greeting
#11 naming to docker.io/effect-ci/image-8df00dd04e81 done
The push refers to repository [registry.cloudflare.com/<account>/effect-ci-bench-ci-images]
image-8df00dd04e81: digest: sha256:c07d7fec428df540acd0936f9a6572afad13312ef9f3987265302d55b26e3960 size: 1998
1.3.5
Hello from an image this run built
Hello from Bun 1.3.5

✓ checkout
✓ bun version depends on checkout
✓ run with bun depends on bun version
✓ Workflow completed
```

The run's steps, in order (`/runs/<id>/events`):

```text
project workflow                       CI_IMAGE_REQUIRED (image-8df00dd04e81)
image-8df00dd04e81: available          (none)
build image-8df00dd04e81:checkout
build image-8df00dd04e81:build image-8df00dd04e81
build image-8df00dd04e81:push image-8df00dd04e81
image-8df00dd04e81: prepare            registry.cloudflare.com/<account>/effect-ci-bench-ci-images@sha256:c07d7fec…
image-8df00dd04e81: clean up images    []
image-8df00dd04e81:project workflow
revoke deploy credentials              4
```

| Step | Runs where | Sees |
| --- | --- | --- |
| `build image-<hash>` | A fresh container: the host's image plus Docker Engine | The run's checkout (the Dockerfile's directory is the build context, so `COPY` works), the internet. No credentials. |
| `push image-<hash>` | The same container | A 15-minute registry login (push and pull, the whole account registry), in its own Docker config, deleted after |
| `prepare` | The host Worker | A 30-minute run token (Workers Containers Write) the issuer mints, revoked when the run ends |

Cloudflare starts a prepared, digest-pinned image from the account's registry
without a Worker deploy ([`POST /containers/image-preparations`](https://developers.cloudflare.com/api/resources/containers/subresources/images/methods/prepare/)),
so the host never redeploys itself. Building needs the [token issuer](#deploy-from-main-with-short-lived-credentials)
(`setup --deploy-from-main`) on any branch. On a host without it, the run fails with what to do:

```console
✗ This run needs image image-3f9c2a1b7e40 built from .agents/ci/Dockerfile, which the host doesn't have.
  To build it in the run, rerun `ci setup --deploy-from-main` to give the host its token issuer,
  then retry: `effect-ci push`. Or deploy the host from a commit with this Dockerfile: each host deploy builds every CI.image.
```

A failed build or push fails the run like any step and prints `Retry: effect-ci push`:
pushing the same commit again starts a new attempt.

`GET /images` lists the images runs built. Each build deletes, from the
registry and that list, every one no run used in 14 days. Images a host
deploy built are the deploy's. Locally, `CI.image` only checks the Dockerfile exists.

## What runs where

| Piece | Purpose |
| --- | --- |
| Worker [`standalone-worker.ts`](./src/standalone-worker.ts "source") | `/capabilities`, `/runs/:id[/events]`, `POST /artifacts/runs`, all behind Access |
| Workflow `<worker>` | One run per commit; `EFFECT_CI_MAX_RUNS` at once. Each check in its own Container |
| Snapshot ledger alarm (no cron) | Keeps a Container snapshot only while runs reuse it. The ledger, the `WorkspaceContainer` named `snapshots:v1`, wakes only for its next due snapshot: one not restored in 24 hours, or one a newer snapshot replaced. It deletes those by id. The provisioned image is kept until a newer one replaces it. An idle host never wakes. An approval's checkpoint goes when the approval is answered ([`snapshot-sweep.ts`](./src/snapshot-sweep.ts "source")) |
| Durable Object `BranchCoordinator` | One per repository and branch: a new commit supersedes only the checks whose inputs it changed |
| Workflow `<worker>-push` | Started by Artifacts `cf.artifacts.repo.pushed` events for the namespace; starts the commit's run, and on a default-branch push re-reads `export const schedule` |
| Durable Object `RepositorySchedule` | One per repository with `export const schedule`: an alarm that runs the default branch's head as a `Schedule` event |
| Container application attached to `WorkspaceContainer` | `cloudflare/debian-trixie`. Checks out the commit and runs the project as `node`, without host credentials |
| Artifacts namespace `<worker>` | Your pushed repositories. The host mints a 10-minute read token per checkout |
| R2 bucket `<worker>-cache` | The files builds wrote, for the deploy that ships them. Containers can't read it. Objects expire a day after upload. A CI deploy whose token predates the task cache grants the token R2 access, and the next deploy adds the bucket |

## Remove the host

```sh
ci teardown                 # lists what setup created; deletes nothing
ci teardown --yes           # deletes it
ci teardown --name effect-ci-team --yes   # another host, or a shared one
```

Without `--name` it removes only this project's own host, in the account you are
signed in to. When other projects have pushed to the host, it lists them and asks for
`--name`: they all lose it. A host that an earlier version set up needs `--name` too: its
record doesn't say which project it is for. The project's `cloudflare` remote goes too.

Teardown reads the record setup keeps in `~/.config/effect-ci/` and deletes the
Worker, its Durable Objects and container application, both Workflows, the push
event subscription, the two Access applications and the agents service token,
its API tokens, the `<worker>-cache` R2 bucket and the
`<worker>.env` agent token file. Its Container images and snapshots go too:
those of the container application in the record, those an earlier version of its
Worker ran on, and the images its runs built (`<worker>-ci-images`). Afterwards teardown looks at the account again. It says
"Removed" only when nothing by the host's names is left. Otherwise it lists what
is, and what each can still do or cost. If it stops half way, run it again: it
goes on from there. A host deployed with `EFFECT_CI_STATE_STORE=cloudflare`
keeps its record in the account: tear it down with the same variable set.

Teardown stops, and deletes nothing, when the host is there but its record isn't
or is of an earlier host by that name (another computer set it up), and when you are signed in to another Cloudflare
account than the one the host was set up in. Setup stops in that second case too.

Kept: the account's Zero Trust organization, the GitHub environment setup wrote,
Workers your projects deployed (`cf workers scripts delete <name>`), and the
Artifacts repositories, which hold your pushed code. Teardown prints the commands
that delete the repositories. Keep the namespace itself: Artifacts does not
reactivate a deleted namespace, so a host set up again under the same name could
not receive pushes.
