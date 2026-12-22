// Reads of Git objects that a commit names, so the repository has them. Artifacts answering "not found"
// is never "nothing there": a folder taken for empty lost its files from a commit, silently.

const emptyTree = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
/** It may only be late: a new object isn't readable everywhere at once. */
const retryMs = [250, 1000];

export class MissingObject extends Error {
  /** What couldn't be read, for a person: a path, or a commit. */
  readonly what: string;
  constructor(what: string) { super(`Artifacts doesn't have ${what}`); this.name = "MissingObject"; this.what = what; }
}

/** What `read` finds, asked three times; throws MissingObject when Artifacts still doesn't have it. */
export const readObject = async <A>(what: string, read: () => Promise<A | null | undefined>): Promise<A> => {
  for (let attempt = 0; ; attempt++) {
    const found = await read();
    if (found !== null && found !== undefined) return found;
    const wait = retryMs[attempt];
    if (wait === undefined) throw new MissingObject(what);
    await new Promise(resolve => setTimeout(resolve, wait));
  }
};

/** The entries of the tree `hash`. Only Git's empty tree has none. */
export const readEntries = async <A>(what: string, hash: string, read: (hash: string) => Promise<ReadonlyArray<A> | null>): Promise<ReadonlyArray<A>> =>
  hash === emptyTree ? [] : readObject(what, async () => { const entries = await read(hash); return entries?.length ? entries : undefined; });
