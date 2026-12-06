# Agent fan-out: agents lint, CI reuses

N coding agents each work in their own git worktree, make a change, and run
`effect-ci run lint`. Each passing lint is signed as **input evidence**: a
SHA-256 of every file and env var Vite+ saw the check read. When the work lands
on `main`, CI runs `effect-ci run lint` with only the public key. If main's files
match an agent's evidence, CI skips lint and marks it verified (`◆`).

```console
$ ./demo.sh 100 queue
agent 1: lint ✓ (signed)
…
agent 100: lint ✓ (signed)
agents done in 638s; main is 8d0bb6d
signed records: 20 (adapter keeps the newest 20 per check)
$ effect-ci run lint   # CI on main 8d0bb6d
CI execution summary: walkthrough/lint
✓ checkout
✓ install depends on checkout
◆ lint depends on install          ← reused, not run
note 6f95cf10 record 0: 3448 inputs, MATCH
```

## Run it

Needs: macOS or Linux, Node 24+, pnpm, Vite+ (`vp`) and openssl. `setup.sh`
adds `effect-ci@^0.1.3` from npm to the app, and the scripts run that copy. To
try an unreleased build, set the optional override
`EFFECT_CI_PACKAGE=/path/effect-ci-*.tgz` (from `pnpm --filter effect-ci pack`).

```sh
./examples/agent-fanout/demo.sh 10 queue     # merge-queue agents: CI reuses
./examples/agent-fanout/demo.sh 10 octopus   # parallel agents, one merge: CI re-runs
```

`demo.sh` copies `examples/vite-react-cloudflare` (the walkthrough starter) to a
temp dir, runs `setup.sh` then `fanout.sh`, and
deletes the temp dir. Set `KEEP=1` to keep it. To use your own app, run
`setup.sh <app>` and then `fanout.sh <app> [N] [mode]`.

| file | what |
|---|---|
| `setup.sh` | installs `overlay/.cloudflare/ci` and adds `effect-ci` + `effect` devDeps. Makes `lint` a `vp lint --deny-warnings` script and creates an ed25519 key in `.effect-ci/keys` (gitignored). |
| `overlay/.cloudflare/ci/ci.ts` | the walkthrough's `ci.ts` with `lint` as `CI.check(…, { reuse: true })` run through `vp run` (traced). No evidence code: `effect-ci run` wires it from `EFFECT_CI_CHECK_PUBLIC_KEY` / `_PRIVATE_KEY` |
| `fanout.sh` | the agents, the merge and the CI check |
| `why-not-reused.mjs` | for each signed record, the first inputs that differ from a checkout |

## What reuses, and what doesn't

Evidence matches only if **every** file the check read is byte-identical. For
`vp lint` that means the root listing, every source file, configs and around
3,250 `node_modules` files.

- **queue** (each agent rebases onto the latest main, lints, then fast-forwards):
  main always equals the last agent's linted tree. CI reuses. Proven with 10 and
  100 agents.
- **octopus** (agents branch from one base, lint in parallel, one merge): the
  merged tree matches no agent's tree, so CI runs lint again. 10 signed records,
  0 matches. Evidence covers a whole tree, not one change, so it does not
  compose across merges.
- Squash merges and rebases that produce the same files still reuse. Commit
  evidence (`gitNotesCheckCache`) does not.

## Bugs this demo found (fixed in `effect-ci` 0.1.3, #499)

1. **`.git` in directory listings.** Vite+ leaves `.git` out of a traced
   directory listing, but `matches()` compared it against raw `readdirSync`. Any
   check that lists the repo root, such as `vp lint`, could never reuse.
2. **Evidence passed through argv.** With `node_modules` traced, each record is
   about 420 KB. The adapter passed all records as one `git notes --message`
   argument. macOS limits argv to 1 MB in total, so the third record failed.
   Linux limits a single argument to 128 KB, so even the first record would
   fail. The adapter swallowed the error, so evidence silently went missing.
   The fix sends the records on stdin.
3. **1 MB `execFileSync` buffer.** Reading notes over 1 MB threw and read as "no
   records", so each write replaced the history with one record. A 20-record
   note is about 8.6 MB.

## Not proven / limits

- **Hosted reuse.** Git-notes evidence is local only. On a self-hosted
  Cloudflare host, use host-issued receipts instead (#501). There,
  `node_modules` is covered by the lockfile, so Mac evidence matches the
  Linux container.
- **Trust.** Each agent holds the signing key, so an agent can sign anything.
  This is fine on your own machine. On a host, receipts are issued only to
  allowed identities (#501).
- **Scale.** Queue mode is serial (about 6.4 s per agent here, including a
  pnpm install per worktree). Concurrent writers race on one notes ref with
  read-modify-write. The adapter keeps the newest 20 records per check.
