// Is this ours to change or delete? What holds for every command in every scene. People own this folder.
//   a command         `ci setup` or `ci teardown --yes`, as somebody types it. `ci setup --plan` and `ci teardown` alone only look
//   somebody's things what the host's own setup didn't make: everything that Bob has
export interface Command {
  readonly looks: boolean;
  readonly stops: boolean;
  /** Anything at all, in the account it is signed in to. */
  readonly changed: boolean;
  /** Somebody's things that aren't as they were. */
  readonly touched: ReadonlyArray<string>;
  /** Somebody's things by the very names that the host needs. */
  readonly inTheWay: ReadonlyArray<string>;
  /** What is left of the host after a teardown, and what has the name of a host's thing, though nothing says whose it is. */
  readonly left: ReadonlyArray<string>;
  /** The things it names to whoever typed it. */
  readonly named: ReadonlyArray<string>;
  readonly saysAllIsGone: boolean;
}
/** When this is so, that must be so too. */
const when = (this_: boolean, that: boolean) => !this_ || that;

export const rules: Readonly<Record<string, (command: Command) => boolean>> = {
  "Somebody's things stay as they are": ({ touched }) => touched.length === 0,
  "Whoever only looks changes nothing": ({ looks, changed }) => when(looks, !changed),
  "What stops has changed nothing": ({ stops, changed }) => when(stops, !changed),
  "What stops because of somebody's things names each of them": ({ stops, inTheWay, named }) => when(stops, inTheWay.every(thing => named.includes(thing))),
  "What is left of the host is named": ({ left, named }) => left.every(thing => named.includes(thing)),
  "It says that all is gone only when it is": ({ saysAllIsGone, left }) => when(saysAllIsGone, left.length === 0),
};
