# About Effect CI

## How it beats GitHub Actions

The replay above runs the same commits on both sides. These are the differences behind it:

|                | GitHub Actions                       | Effect CI                                               |
| -------------- | ------------------------------------ | ------------------------------------------------------- |
| Start          | Queue for a runner VM                | A Workflow on your host, from a warm workspace snapshot |
| Merge commits  | Every check runs again               | Checks that passed on the same files are reused         |
| Caching        | `actions/cache` keys by hand         | Vite+ traces each command's inputs; nothing to configure |
| Configuration  | YAML per workflow                    | Your `package.json` scripts, or one TypeScript file in `.cloudflare/ci/` |
| See the plan   | Push, then read the log              | `effect-ci plan`                                        |
| Run it locally | No                                   | `effect-ci run`                                         |
| Approval       | Environment settings, in the browser | `approval.request(…)`, answered in the terminal         |
| Credentials    | Repository secrets, or OIDC trust you set up | Opt-in: a deploy token per run on `main`, revoked when it ends |

The [walkthrough](../../examples/demo/README.md) tries the plan, local runs, caching, approval and credentials on a real app.

> **Prototype.** CI experiments by Eric Clemmons.
