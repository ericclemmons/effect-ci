// How a change gets onto main: the scenes. People own this folder.
// A scene is a list, in the order it happens: what somebody does or a check says, and then what the host does.
//
//   lands        main has it, and whoever pushed it has heard so. It has shipped, too: without a queue only once it passed
//   is refused   it stays off main, and whoever pushed it has heard why
//
// Whether main has a queue is up to the ci.ts that main is at (CI.mergeQueue). `scenes` are with one, `withoutAQueue` without.
//
// Each one is played three ways: by the model, by the host's real code, and by that code again and again
// while one call to the outside fails, loses its answer, or the host restarts right after it. It must always end like this.

/** What somebody pushes to main. Everybody starts from main as it was at the beginning. */
type Change = "login" | "search" | "prices" | "the fix";
type Happens =
  | `${"Ada" | "Bob" | "Cid"} pushes ${Change}`
  | `${"Ada" | "Bob" | "Cid"} pushes ${Change} on top of ${Change}`       // with everything in it
  | `${"Ada" | "Bob" | "Cid"} pushes ${Change}, to the same line as ${Change}`
  | `${Change} passes` | `${Change} fails`                                // its checks do
  | `${Change} fails, with ${Change} in it`                               // the other one is broken, or the two don't go together
  | `somebody stops the checks of ${Change}`
  | `${Change} asks a person` | `somebody says yes to ${Change}`
  // Straight to where Git keeps main. The host hears of it a moment later, and nobody tells them how it ends.
  | `${"Ada" | "Bob" | "Cid"} pushes ${Change} around the host` | "the host hears of it";
type Then = `${Change} lands` | `${Change} is refused` | `${Change} is refused: it conflicts with main` | `main is without ${Change} again`;
export type Scene = { readonly name: string; readonly happens: ReadonlyArray<readonly [Happens, ...ReadonlyArray<Then>]> };

/** Main has a merge queue: what doesn't pass stays off it. */
export const scenes: ReadonlyArray<Scene> = [
  {
    name: "A change that passes lands",
    happens: [
      ["Ada pushes login"],
      ["login passes", "login lands"],
    ],
  },
  {
    name: "A change whose checks fail stays off main",
    happens: [
      ["Ada pushes login"],
      ["login fails", "login is refused"],
    ],
  },
  {
    name: "Stopping the checks is a no",
    happens: [
      ["Ada pushes login"],
      ["Bob pushes search"],
      ["somebody stops the checks of login", "login is refused"],
      ["search passes", "search lands"],
    ],
  },

  // ── One after the other ───────────────────────────────────────────────────
  {
    name: "Changes land in the order they came, whichever passes first",
    happens: [
      ["Ada pushes login"],
      ["Bob pushes search"],
      ["Cid pushes prices"],
      ["prices passes"],
      ["search passes"],
      ["login passes", "login lands", "search lands", "prices lands"],
    ],
  },
  {
    name: "A good change behind a broken one still lands",
    happens: [
      ["Ada pushes login"],
      ["Bob pushes search"],
      ["login fails", "login is refused"],
      ["search passes", "search lands"],
    ],
  },
  {
    name: "Whoever is behind somebody who waits for a yes lands after them",
    happens: [
      ["Ada pushes login"],
      ["Bob pushes search"],
      ["login asks a person"],
      ["search passes"],
      ["somebody says yes to login", "login lands", "search lands"],
    ],
  },

  // ── Ada pushes twice ──────────────────────────────────────────────────────
  // On her own branch the second push stops the checks of the first (../reuse). On main nothing is stopped: she gets an answer to each.
  {
    name: "Pushing again doesn't stop the first push: both land",
    happens: [
      ["Ada pushes login"],
      ["Ada pushes search on top of login"],
      ["search passes"],
      ["login passes", "login lands", "search lands"],
    ],
  },
  {
    name: "A fix, pushed before the broken one is done, lands",
    happens: [
      ["Ada pushes login"],
      ["Ada pushes the fix on top of login"],
      ["login fails", "login is refused"],
      ["the fix passes", "the fix lands"],
    ],
  },
  {
    name: "What is built on a broken change is refused with it",
    happens: [
      ["Ada pushes login"],
      ["Ada pushes search on top of login"],
      ["login fails", "login is refused"],
      ["search fails, with login in it", "search is refused"],
    ],
  },

  // ── Two changes that don't go together ────────────────────────────────────
  {
    name: "Two people change the same line: the first one wins",
    happens: [
      ["Ada pushes login"],
      ["Bob pushes search, to the same line as login"],
      ["login passes", "login lands", "search is refused: it conflicts with main"],
    ],
  },
  {
    name: "Two people change the same line, and the first one fails: the second one lands",
    happens: [
      ["Ada pushes login"],
      ["Bob pushes search, to the same line as login"],
      ["login fails", "login is refused"],
      ["search passes", "search lands"],
    ],
  },
  {
    name: "Two changes pass alone and break together: only the first one lands",
    happens: [
      ["Ada pushes login"],
      ["Bob pushes search"],
      ["Cid pushes prices"],
      ["login passes", "login lands"],
      ["search fails, with login in it", "search is refused"],
      ["prices passes", "prices lands"],
    ],
  },

  // ── Around the host ───────────────────────────────────────────────────────
  {
    name: "A push around the host is taken back, and lands once it passes",
    happens: [
      ["Ada pushes login around the host"],
      ["the host hears of it", "main is without login again"],
      ["login passes", "login lands"],
    ],
  },
  {
    name: "A push around the host that fails stays off main",
    happens: [
      ["Ada pushes login around the host"],
      ["the host hears of it", "main is without login again"],
      ["login fails"],
    ],
  },
  {
    name: "Two pushes around the host, one on top of the other: both are checked, and both land",
    happens: [
      ["Ada pushes login around the host"],
      ["Bob pushes search around the host"],
      ["the host hears of it", "main is without search again", "main is without login again"],
      ["login passes", "login lands"],
      ["search passes", "search lands"],
    ],
  },
  {
    name: "A broken push around the host doesn't take down the next one",
    happens: [
      ["Ada pushes login around the host"],
      ["the host hears of it", "main is without login again"],
      ["Bob pushes search"],
      ["login fails"],
      ["search passes", "search lands"],
    ],
  },
];

/** Main has no queue: a change lands at once, and main's own run checks it then. What fails there is on main, and never ships (./rules.ts). */
export const withoutAQueue: ReadonlyArray<Scene> = [
  {
    name: "Without a queue a change lands at once, and stays on main when its checks fail",
    happens: [
      ["Ada pushes login", "login lands"],
      ["Bob pushes search", "search lands"],
      ["search passes"],
      ["login fails"],
    ],
  },
  {
    name: "Without a queue two people change the same line: the first one wins, also when it is broken",
    happens: [
      ["Ada pushes login", "login lands"],
      ["Bob pushes search, to the same line as login", "search is refused: it conflicts with main"],
      ["login fails"],
    ],
  },
];
