# About Effect CI

## Typical CI vs Effect CI

Every section below shows one of these rows working, typical CI on the left and Effect CI on the right:

|                  | Typical CI (GitHub Actions)               | Effect CI                                               |
| ---------------- | ----------------------------------------- | ------------------------------------------------------- |
| Where code lives | GitHub; a runner VM clones it             | Cloudflare Artifacts; your host is the Git remote       |
| Start            | Queue for a runner VM                     | A Workflow on your host, from a warm workspace snapshot |
| Merge commits    | Every check runs again                    | Checks that passed on the same files are reused         |
| Caching          | `actions/cache` keys by hand              | Vite+ traces each command's inputs; nothing to configure |
| A new push       | `cancel-in-progress` cancels the whole run | Cancels only the checks whose inputs changed            |
| Configuration    | YAML per workflow                         | Your `package.json` scripts, or one TypeScript file, `.agents/ci.ts` |
| See the plan     | Push, then read the log                   | `ci plan`                                               |
| Run it locally   | No                                        | `ci run`                                                |
| Approval         | Environment settings, in the browser      | `approval.request(…)`, answered in the terminal         |
| Main             | Branch rules and a merge queue, set in Settings | Protected by the host: `main` moves only to a commit that passed |
| Credentials      | Repository secrets, or OIDC trust you set up | Opt-in: a deploy token per run on `main`, revoked when it ends |

> [!TIP]
> The [walkthrough](../../examples/demo/README.md) tries the plan, local runs, caching, approval and credentials on a real app.

> **Prototype.** CI experiments by Eric Clemmons.
