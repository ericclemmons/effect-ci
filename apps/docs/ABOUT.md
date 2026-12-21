# About Effect CI

## Typical CI vs Effect CI

Every section below shows one of these rows working, Effect CI on the left and typical CI on the right:

|                  | Effect CI                                               | Typical CI (GitHub Actions)               |
| ---------------- | ------------------------------------------------------- | ----------------------------------------- |
| Where code lives | Cloudflare Artifacts; your host is the Git remote       | GitHub; a runner VM clones it             |
| Start            | A Workflow on your host, from a warm workspace snapshot | Queue for a runner VM                     |
| Merge commits    | The merge queue checks the exact commit that lands; main reuses that run | Every check runs again                    |
| Caching          | Vite+ traces each command's inputs; nothing to configure | `actions/cache` keys by hand              |
| A new push       | Cancels only the checks whose inputs changed            | `cancel-in-progress` cancels the whole run |
| Configuration    | Your `package.json` scripts, or one TypeScript file, `.agents/ci.ts` | YAML per workflow                         |
| See the plan     | `ci plan`                                               | Push, then read the log                   |
| Run it locally   | `ci run`                                                | No                                        |
| Approval         | `approval.request(…)`, answered in the terminal         | Environment settings, in the browser      |
| Main             | Protected by the host: `main` moves only to a commit that passed | Branch rules and a merge queue, set in Settings |
| Credentials      | Opt-in: a deploy token per run on `main`, never inside the container, revoked when it ends | Repository secrets, or OIDC trust you set up |

> [!TIP]
> The [walkthrough](../../examples/demo/README.md) tries the plan, local runs, caching, approval and credentials on a real app.
