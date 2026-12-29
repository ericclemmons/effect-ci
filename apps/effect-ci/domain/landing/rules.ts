// How a change gets onto main: the rules. People own this folder. Agents own the code, and may do there what they like as long as it keeps to this.
// To change what the host does, change it here first.
//
//   a change      what somebody pushes to main, with everything in it
//   a candidate   what main would be with that change: the change, on top of one exact commit
//   it ships      main's own run of it gets to its deploy; or an earlier run deployed the very same files already
//   a queue       main's ci.ts may ask for one (CI.mergeQueue): then a change is checked before it lands, and otherwise right after
//
// Not in here: how fast it goes, the texts people read, spending limits, whether a deploy succeeds.
// Somebody may push to main around the host, straight to where Git keeps it. The host takes that back and checks it first.
// Known limit: in the moment before it does, main is at something nobody checked, and somebody else may hear too early that main has
// their change. What always holds, also then: with a queue nothing lands unchecked, nothing else ships, and main ends at a commit that passed.
import { heardAbout, landed, refused, sameCommit, waitsForChecks, whatBecameOf, when, type Candidate, type Change, type Everything, type RulesAbout, type Together } from "./words.ts";

// ── At every moment ─────────────────────────────────────────────────────────

export const change = {
  "Whoever hears that it landed has it on main": (change) => when(change.heard === "it landed", change.timesOnMain === 1),
  "No change is on main twice": (change) => change.timesOnMain <= 1,
  "What was refused gets onto main only inside another push": (change) => when(refused(change), !landed(change)),
  "Nobody hears two answers about one change": (change) => change.answers <= 1,
} satisfies RulesAbout<Change>;

export const candidate = {
  "What lands is on top of exactly what main was": (candidate) => when(candidate.landed, candidate.onto === candidate.mainWas),
  "Only what passed ships": (candidate) => when(candidate.timesShipped > 0, candidate.found === "it passed"),
  "Only what landed ships, and only once": (candidate) => when(candidate.timesShipped > 0, candidate.landed && candidate.timesShipped === 1),
} satisfies RulesAbout<Candidate>;

export const together = {
  "People hear what really became of it": ({ change, candidate }) => when(heardAbout(change, candidate), change.heard === whatBecameOf(candidate)),
  "Whoever is refused hears about their own change": ({ change, candidate }) => when(refused(change) && heardAbout(change, candidate), candidate.change === change.id),
  "Nobody is refused because of a change that did not land": ({ change, below }) => when(refused(change) && sameCommit(change.onTopOf, below), below.landed),
  "Changes land in the order they came": ({ first, later }) => when(landed(first) && landed(later) && first.pushedAs < later.pushedAs, first.landedAs < later.landedAs),
} satisfies RulesAbout<Together>;

/** Only where main has a queue. */
export const withAQueue = {
  "What lands has passed, on top of exactly what main was": ({ candidate }) => when(candidate.landed, candidate.found === "it passed" && candidate.onto === candidate.mainWas),
  "Main is only ever at a commit that passed": ({ main, candidate }) => when(sameCommit(main.at, candidate), candidate.landed && candidate.found === "it passed"),
} satisfies RulesAbout<Together>;

// ── Once nothing moves any more ─────────────────────────────────────────────

export const inTheEnd = {
  "What landed and passed has shipped": ({ candidates }) => candidates.every((candidate) => when(candidate.landed && candidate.found === "it passed", candidate.timesShipped === 1)),
  "Whoever pushed has heard, unless they wait for checks that still run": ({ changes, candidates }) =>
    changes.every((change) => when(change.pushedAs > 0, change.answers === 1 || waitsForChecks(change, { changes, candidates }))),
} satisfies RulesAbout<Everything>;

// ── What must be able to happen: code that refuses everything keeps all the rules above ──

export const canHappen = {
  "A change lands": ({ changes }) => changes.some(landed),
  "With a queue, a change is refused because it did not pass": ({ changes }) => changes.some((change) => change.heard === "it did not pass"),
  "A change is refused because it conflicts with main": ({ changes }) => changes.some((change) => change.heard === "it conflicts with main"),
  "Without a queue, a change lands and does not pass": ({ candidates }) => candidates.some((candidate) => candidate.landed && candidate.found === "it did not pass"),
} satisfies RulesAbout<Everything>;
