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

The stage step first asks npm for this version, so it stages it once:

[`scripts/stage.mjs`](./scripts/stage.mjs "source {13,19-20}")

`ci.npmrc` gives the token to that script's npm commands only. Your own `npm login`
approves:

[`ci.npmrc`](./ci.npmrc "source")

## See the plan

```console
$ ci plan
▸ Push to main
○ build
  $ npm run build
○ test depends on build
  $ npm test
○ pack depends on test
  $ npm pack
○ stage depends on pack
  secrets: NPM_TOKEN
  $ node scripts/stage.mjs > stage.json
⏸ Publish to npm? depends on stage
○ approve if approved
  if: ref in [refs/heads/main]

▸ Push to another branch
○ build
  $ npm run build
○ test depends on build
  $ npm test
○ pack depends on test
  $ npm pack

▸ Merge queue
  same as Push to another branch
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

✓ passed in <…> s                                                          ran 6
```

`n` or Enter leaves the version staged and fails the run. The next run finds that
stage and asks again:

```console
$ EFFECT_CI_ENV=NPM_TOKEN ci run
⏸ Approval requested: Publish to npm?
  Approving runs: npm stage approve 86924a69-524a-4361-8478-e690f056b704
Approve? [y/N] n
Error [CI_APPROVAL_REJECTED]: approve was rejected
$ EFFECT_CI_ENV=NPM_TOKEN ci run
⏸ Approval requested: Publish to npm?
  Approving runs: npm stage approve 86924a69-524a-4361-8478-e690f056b704
Approve? [y/N] y
Staged package 86924a69-524a-4361-8478-e690f056b704 approved and published successfully.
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

Once published, a run stages nothing and asks nothing. The stage step always
runs: what a command with a secret writes is never kept for reuse.

```console
$ EFFECT_CI_ENV=NPM_TOKEN ci run
✓ passed in <…> s                                               ran 2 · reused 3

  ⚡ build  reused: inputs unchanged
  ⚡ test   reused: inputs unchanged
  ⚡ pack   reused: inputs unchanged
```

Change the code without a new version, and npm refuses it:

```console
$ EFFECT_CI_ENV=NPM_TOKEN ci run
npm error You cannot publish over the previously published versions: 1.0.0.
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
