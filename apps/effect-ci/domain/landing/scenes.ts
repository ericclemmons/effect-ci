// How a change gets onto main: the scenes. People own this folder.
// Each one is played three ways: by the model, by the host's real code, and by that code again and again
// while one call to the outside fails, loses its answer, or the host restarts right after it. It must always end like this.
import type { Answer } from "./words.ts";

type What =
  | "passes" | "fails"
  | "is stopped"                      // by somebody, while its checks run
  | "passes after a yes"              // its checks wait for a person, who says yes
  | `conflicts with ${string}`        // both change the same line
  | `breaks with ${string}`;          // each passes alone, not together
type Scene = {
  /** Who pushes what, all at once. The host gets them in this order. */
  readonly pushed: Readonly<Record<string, What>>;
  /** What main has gained at the end, oldest first. All of it has shipped, once. */
  readonly onMain: ReadonlyArray<string>;
  readonly heard: Readonly<Record<string, typeof Answer.Type>>;
  /** Who pushes straight to where Git keeps main, around the host. Nobody tells them how it ends. */
  readonly aroundTheHost?: ReadonlyArray<string>;
};

export const scenes: Readonly<Record<string, Scene>> = {
  "A change that passes lands": {
    pushed: { Ada: "passes" },
    onMain: ["Ada"],
    heard: { Ada: "it landed" },
  },
  "A change whose checks fail stays off main": {
    pushed: { Ada: "fails" },
    onMain: [],
    heard: { Ada: "it did not pass" },
  },
  "Stopping the checks is a no": {
    pushed: { Ada: "is stopped", Bob: "passes" },
    onMain: ["Bob"],
    heard: { Ada: "it did not pass", Bob: "it landed" },
  },
  "Three changes at once land in the order they came": {
    pushed: { Ada: "passes", Bob: "passes", Cid: "passes" },
    onMain: ["Ada", "Bob", "Cid"],
    heard: { Ada: "it landed", Bob: "it landed", Cid: "it landed" },
  },
  "A good change behind a broken one still lands": {
    pushed: { Ada: "fails", Bob: "passes" },
    onMain: ["Bob"],
    heard: { Ada: "it did not pass", Bob: "it landed" },
  },
  "Two people change the same line: the first one wins": {
    pushed: { Ada: "passes", Bob: "conflicts with Ada" },
    onMain: ["Ada"],
    heard: { Ada: "it landed", Bob: "it conflicts with main" },
  },
  "… but when the first one fails, the second one lands": {
    pushed: { Ada: "fails", Bob: "conflicts with Ada" },
    onMain: ["Bob"],
    heard: { Ada: "it did not pass", Bob: "it landed" },
  },
  "Two changes pass alone and break together: only the first one lands": {
    pushed: { Ada: "passes", Bob: "breaks with Ada", Cid: "passes" },
    onMain: ["Ada", "Cid"],
    heard: { Ada: "it landed", Bob: "it did not pass", Cid: "it landed" },
  },
  "Whoever is behind somebody who waits for a yes still lands after them": {
    pushed: { Ada: "passes after a yes", Bob: "passes" },
    onMain: ["Ada", "Bob"],
    heard: { Ada: "it landed", Bob: "it landed" },
  },
  "A push around the host is taken back, and lands once it passes": {
    pushed: { Ada: "passes" },
    aroundTheHost: ["Ada"],
    onMain: ["Ada"],
    heard: {},
  },
  "… and stays off main when it fails": {
    pushed: { Ada: "fails" },
    aroundTheHost: ["Ada"],
    onMain: [],
    heard: {},
  },
  "Two pushes around the host, one after the other: both are checked, and both land": {
    pushed: { Ada: "passes", Bob: "passes" },
    aroundTheHost: ["Ada", "Bob"],
    onMain: ["Ada", "Bob"],
    heard: {},
  },
  "A broken push around the host doesn't take down the next one": {
    pushed: { Ada: "fails", Bob: "passes" },
    aroundTheHost: ["Ada"],
    onMain: ["Bob"],
    heard: { Bob: "it landed" },
  },
};
