# Publish to npm with your npm 2FA as the approval

From January 2027, npm stops direct publishing with granular tokens. Outside
[trusted publishing](https://docs.npmjs.com/trusted-publishers) (GitHub Actions,
GitLab and a few other hosted runners), CI runs
[`npm stage publish`](https://docs.npmjs.com/staged-publishing), and a maintainer
approves the staged version with 2FA.

On `main`, this workflow builds, tests and packs, stages the tarball with a publish-only
`NPM_TOKEN`, then asks you. Approving runs `npm stage approve` in your terminal,
so npm's own 2FA prompt is the approval.

[`.agents/ci.ts`](./.agents/ci.ts "source")

`ci.npmrc` gives the token to `npm stage publish` only. Your own `npm login`
approves:

[`ci.npmrc`](./ci.npmrc "source")

## See the plan

```console
$ ci plan
○ build
  $ npm run build
○ test depends on build
  $ npm test
○ pack depends on test
  $ npm pack
○ stage depends on pack
  secrets: NPM_TOKEN
  $ npm stage publish *.tgz --userconfig ci.npmrc --json > stage.json
⏸ Publish to npm? depends on stage
○ approve if approved
  if: ref in [refs/heads/main]
```

```mermaid
flowchart LR
  step_build["build"]
  step_test["test"]
  step_pack["pack"]
  step_stage["stage"]
  approval_approve{"Publish to npm?"}
  step_approve["approve (conditional)"]
  step_build --> step_test
  step_test --> step_pack
  step_pack --> step_stage
  step_stage --> approval_approve
  approval_approve -- approved --> step_approve
```

## Run it

On `main` (a branch stops at the pack):

```sh
export NPM_TOKEN=npm_…   # granular token with publish access, no 2FA bypass
EFFECT_CI_ENV=NPM_TOKEN ci run
```

Answer `y`, then complete npm's 2FA in the browser. This output is from
[the local registry](#try-it-without-npm), so URLs are `localhost`:

```console
$ EFFECT_CI_ENV=NPM_TOKEN ci run
> @acme/greet@1.0.0 build
Built dist/index.js
> @acme/greet@1.0.0 test
✔ greets a person
acme-greet-1.0.0.tgz
npm notice Staging to http://localhost:4874/ with tag latest and default access

⏸ Approval requested: Publish to npm?
  npm staged @acme/greet@1.0.0. Approve it with npm 2FA here, or later on npmjs.com under Staged Packages.
  Approving runs: npm stage approve fead18df-2316-468e-a3fb-adc9ac6415fd
Approve? [y/N] y
npm notice Approving staged package fead18df-2316-468e-a3fb-adc9ac6415fd
Authenticate your account at:
http://localhost:4874/auth/d06d88dd-eadc-4055-86d7-e48271352874
Press ENTER to open in the browser...

Staged package fead18df-2316-468e-a3fb-adc9ac6415fd approved and published successfully.

✓ build
✓ test depends on build
✓ pack depends on test
✓ stage depends on pack
✓ Publish to npm? depends on stage
✓ approve if approved
```

`n` or Enter leaves the version staged and fails the run. The next run replays
stage with the same stage id and asks again:

```console
$ EFFECT_CI_ENV=NPM_TOKEN ci run
⏸ Approval requested: Publish to npm?
Approve? [y/N]
Error [CI_APPROVAL_REJECTED]: approve was rejected
$ EFFECT_CI_ENV=NPM_TOKEN ci run
⏸ Approval requested: Publish to npm?
  Approving runs: npm stage approve 70e9642e-b214-4de1-8da2-4a68b708b0ae
Approve? [y/N] y
Staged package 70e9642e-b214-4de1-8da2-4a68b708b0ae approved and published successfully.
✓ stage ⚡ cached depends on pack
✓ Publish to npm? depends on stage
```

Or approve it later with `npm stage approve <id>` or on npmjs.com.

Agents and CI have no terminal, and a phone can't answer npm's 2FA, so the
approval gets no one-tap links. The run stages, then prints how to approve:

```console
$ EFFECT_CI_ENV=NPM_TOKEN ci run < /dev/null
npm notice Staging to http://localhost:4874/ with tag latest and default access
Error [CI_APPROVAL_UNAVAILABLE]: Publish to npm? npm staged @acme/greet@1.0.0. Approve it with npm 2FA here, or later on npmjs.com under Staged Packages.
  Approve: npm stage approve 75013543-2a8b-4900-b8c4-5cf4c6ef5bcc
  Or run it here: EFFECT_CI_APPROVAL_PUBLISH_TO_NPM=true
```

## Run it again

Nothing changed, so every step replays and the approval shows as previously
approved. `npm stage approve` doesn't run again:

```console
$ EFFECT_CI_ENV=NPM_TOKEN ci run
✓ Publish to npm? ⚡ previously approved
✓ build ⚡ cached
✓ test ⚡ cached depends on build
✓ pack ⚡ cached depends on test
✓ stage ⚡ cached depends on pack
✓ Publish to npm? ⚡ previously approved depends on stage
✓ approve if approved
```

`--force` runs every step. npm refuses to stage a version twice:

```console
$ EFFECT_CI_ENV=NPM_TOKEN ci run --force
npm error You cannot publish over the previously published versions: 1.0.0.
Error [CI_COMMAND_FAILED]: Command failed (1): npm stage publish *.tgz --userconfig ci.npmrc --json > stage.json
```

Bump the version (`npm version patch`) to publish again.

## Try it without npm

[`verification/try-local.sh`](./verification/try-local.sh "source") runs the
same workflow against a local [Verdaccio](https://verdaccio.org). Verdaccio has
no stage routes, so [`stage-registry.mjs`](./verification/stage-registry.mjs "source")
adds them in front, with npm's web 2FA flow. Open the printed link to approve.

```sh
examples/npm-publish/verification/try-local.sh
```

It proves the real npm CLI's stage and approve requests, the 2FA prompt in the
same terminal, and that approval uses your login, not `NPM_TOKEN`. It does not
prove npmjs.com's own stage service, its placeholder `0.0.0-stage` version for
new packages, or its 2FA pages.

## Compare with GitHub Actions

On GitHub-hosted runners, trusted publishing needs no token: give the job
`id-token: write` and run `npm stage publish`. Approval still happens on npm,
in the browser or with `npm stage approve`. GitHub has no step that hands a
maintainer's terminal to npm.
