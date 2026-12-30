# What the host decides

Each folder here is one thing the host decides, in words anybody can read. People own these files. Agents own the code that keeps to them. Each pull request that changes this folder carries a page that draws them all, with what it changes on top (`node apps/effect-ci/models/page.ts HEAD > page.html`).

| Folder | The question it answers |
| --- | --- |
| [landing](landing) | Which commit is main at, who hears what, and which branch is protected? |
| [reuse](reuse) | Does an earlier pass still count? |
| [approvals](approvals) | Who must say yes, and to exactly what? |
| [shipping](shipping) | What is live, and may this commit replace it? |
| [ownership](ownership) | Is this ours to change or delete? |
| [access](access) | Who gets in, and which check gets which secret? |

## In a folder

- **`scenes.ts`**: a scene is a list in the order it happens: what somebody does, then what the host does. Where no order matters it is a table. Start here. A new case is a few lines.
- **`rules.ts`**: what holds in every case, also in those nobody wrote down.

In [landing](landing) all of it is typed code, and the other five will follow: `landing.ts` has what somebody can do (commands), what everybody can see (events), what follows from what, and the rules. `scenes.ts` is made of those: `when(new PushToMain({ change: login }))`, `then(main, new Landed({ change: login }))`. A change to either is a few green and red lines in the diff, and what no longer fits doesn't compile.

## Change what the host does

1. Change the scene or the rule first.
2. Run its test: `node --test apps/effect-ci/src/landing-domain.test.ts`. It fails, and says how the host differs.
3. Change the code until it passes.

A test that fails without a change here means the code is wrong, not the scene.

Every scene is played on the host's real code, in memory. [`../models`](../models) holds what plays the outside: Git's storage, runs, restarts, calls that fail.

## What belongs here

A decision does, when you can say it without naming a technology, the order of events matters, and a wrong answer is expensive and quiet. How it is carried out stays in ordinary tests: Git's bytes, Cloudflare, Containers, what is printed.
