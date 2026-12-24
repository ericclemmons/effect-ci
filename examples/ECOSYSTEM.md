# Ecosystem

Keep the tools you already use. Start with [the walkthrough](./walkthrough/README.md).

| Tool | Try it | Who owns what |
| --- | --- | --- |
| [npm](./node-npm) | Existing scripts and lockfile | npm installs; Effect CI invokes scripts. |
| [pnpm](./node-pnpm) | Existing scripts and lockfile | pnpm installs; Effect CI invokes scripts. |
| [Vite+](./vite-plus-cache) | Automatic task input/output tracking | Vite+ decides cache hits. Effect CI runs it and the host preserves its cache. |
| [Turborepo](./turborepo-cache) | Existing task graph and cache | Turbo owns dependencies and cache keys. No second graph to configure inside those commands. |
| [Distributed Turbo](./turbo-distributed) | Existing CI tags, isolated task snapshots | Experimental adapter maps the native graph to CI actions; Turbo keeps hashing and cache execution. |
| [GitHub](./GITHUB.md) | Actions, native checks, deployment identity | Choose an entrypoint; keep the same project commands. |
| [GitLab](./gitlab-source) | Source checkout | Public pinned commits in the fixture; not a GitLab webhook/check integration. |
| [Cloudflare](./cloudflare-runner) | Remote runner | The host owns compute, identity, and persistent cache policy. |

## Caching has separate owners

| Reuse | Owner | Avoids |
| --- | --- | --- |
| Dependency downloads | Package manager and host cache policy | Downloading the same packages; the locked install still runs. |
| Task outputs | Vite+ or Turbo | Recomputing work with unchanged inputs. |
| Check passes | Effect CI host, in its own record | Repeating a check when nothing it read has changed, on its branch and when that branch lands. |

`effect-ci push` runs the commit on your host. It does **not** enable a task cache,
enroll a repository, or make local results trusted: the host skips a check only
on a pass from one of its own runs.

[Vite+ automatic data tracking](https://viteplus.dev/guide/automatic-data-tracking)
can remove hand-written input/output globs for cache-enabled tasks. Arbitrary
commands still need explicit environment-variable tracking when it affects results.

Turbo's task graph and cache are not a hosted scheduler that runs uncached tasks
on separate machines. The [distributed Turbo prototype](./turbo-distributed)
proves local graph-driven fan-out with filesystem snapshots, not hosted scheduling.
