// The host rebases a queued push onto the commit ahead of it, without git:
// Artifacts can read trees and commits, and accepts a pack over receive-pack,
// so the host merges trees itself and writes the new trees and commits as a pack.
//
// The merge is per path, not per line: a file both sides changed differently is
// a conflict, even when the changes would merge line by line. Directories merge
// recursively, and only directories both sides changed are read at all.
//
// Nothing is guessed: a tree or commit that can't be read stops the rebase.
import { MissingObject, readEntries, readObject } from "./read-object.ts";

const encoder = new TextEncoder();
const zero = "0".repeat(40);
export const emptyTree = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

export interface TreeEntry { readonly name: string; readonly mode: string; readonly hash: string }
export interface CommitInfo {
  readonly treeHash: string; readonly parents: ReadonlyArray<string>; readonly message: string;
  readonly author: { readonly name: string; readonly email: string }; readonly authoredAt: number; readonly committedAt: number;
}
/** What the rebase reads: Artifacts' readTree and readCommit. */
export interface ObjectReader {
  readTree(hash: string): Promise<ReadonlyArray<TreeEntry> | null>;
  readCommit(hash: string): Promise<CommitInfo | null>;
}
export interface GitObject { readonly type: "commit" | "tree"; readonly body: Uint8Array<ArrayBuffer>; readonly entries?: ReadonlyArray<TreeEntry> }

const concat = (...parts: Uint8Array[]): Uint8Array<ArrayBuffer> => {
  const out = new Uint8Array(parts.reduce((size, part) => size + part.length, 0));
  parts.reduce((offset, part) => (out.set(part, offset), offset + part.length), 0);
  return out;
};
const hex = (bytes: Uint8Array) => [...bytes].map(byte => byte.toString(16).padStart(2, "0")).join("");
const sha1 = async (bytes: Uint8Array<ArrayBuffer>) => new Uint8Array(await crypto.subtle.digest("SHA-1", bytes));

/** A Git object's ID: SHA-1 of "<type> <size>\0<body>". */
export const objectId = async (object: GitObject) =>
  hex(await sha1(concat(encoder.encode(`${object.type} ${object.body.length}\0`), object.body)));

const isTree = (mode: string) => mode === "40000" || mode === "040000";

/** Git orders tree entries by name, a subtree's name as if it ended in "/". */
const treeBody = (entries: ReadonlyArray<TreeEntry>) => {
  const key = (entry: TreeEntry) => encoder.encode(isTree(entry.mode) ? `${entry.name}/` : entry.name);
  const compare = (a: Uint8Array, b: Uint8Array) => {
    for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i] !== b[i]) return a[i]! - b[i]!;
    return a.length - b.length;
  };
  const sorted = [...entries].sort((a, b) => compare(key(a), key(b)));
  return concat(...sorted.map(entry => concat(encoder.encode(`${isTree(entry.mode) ? "40000" : entry.mode} ${entry.name}\0`),
    Uint8Array.from(entry.hash.match(/../g)!.map(byte => Number.parseInt(byte, 16))))));
};

export class Conflict { readonly path: string; constructor(path: string) { this.path = path; } }

const same = (a?: TreeEntry, b?: TreeEntry) => a?.mode === b?.mode && a?.hash === b?.hash;

/** A tree's entries by name; one an earlier replayed commit made is in `objects`, not in storage yet. */
const entriesOf = async (reader: ObjectReader, objects: ReadonlyMap<string, GitObject>, hash: string, path: string) =>
  new Map((objects.get(hash)?.entries ?? await readEntries(path || "the root folder", hash, tree => reader.readTree(tree))).map(entry => [entry.name, entry]));

/** Three-way merge of trees: what `theirs` changed since `base`, applied to `ours`.
 * New trees go into `objects`. Throws Conflict for a path both sides changed differently. */
export const mergeTrees = async (reader: ObjectReader, base: string, ours: string, theirs: string,
  objects: Map<string, GitObject>, path = ""): Promise<string> => {
  if (theirs === base || ours === theirs) return ours;
  if (ours === base) return theirs;
  // A tree an earlier replayed commit made is not in storage yet.
  const [bm, om, tm] = await Promise.all([base, ours, theirs].map(hash => entriesOf(reader, objects, hash, path)));
  const merged: TreeEntry[] = [];
  for (const name of new Set([...om!.keys(), ...tm!.keys(), ...bm!.keys()])) {
    const [be, oe, te] = [bm!.get(name), om!.get(name), tm!.get(name)];
    let entry: TreeEntry | undefined;
    if (same(te, be)) entry = oe;
    else if (same(oe, be) || same(oe, te)) entry = te;
    // Directories merge inside, a missing one as empty; one that ends up empty is gone.
    else if ([be, oe, te].every(e => !e || isTree(e.mode))) {
      const hash = await mergeTrees(reader, be?.hash ?? emptyTree, oe?.hash ?? emptyTree, te?.hash ?? emptyTree, objects, `${path}${name}/`);
      if (hash !== emptyTree) entry = { name, mode: "40000", hash };
    }
    else throw new Conflict(`${path}${name}`);
    if (entry) merged.push(entry);
  }
  const tree: GitObject = { type: "tree", body: treeBody(merged), entries: merged };
  const hash = await objectId(tree);
  objects.set(hash, tree);
  return hash;
};

/** Reads the trees again and throws for a path where `merged` isn't as in `ours`, though `theirs` never changed it
 * since `base`: a replayed commit changes only what it changed where it was written. */
const onlyItsChanges = async (reader: ObjectReader, objects: ReadonlyMap<string, GitObject>, base: string, ours: string, theirs: string, merged: string, path = ""): Promise<void> => {
  if (merged === ours || (ours === base && merged === theirs)) return;
  const [bm, om, tm, mm] = await Promise.all([base, ours, theirs, merged].map(hash => entriesOf(reader, objects, hash, path)));
  await Promise.all([...new Set([...om!.keys(), ...mm!.keys()])].map(async name => {
    const [be, oe, te, me] = [bm!.get(name), om!.get(name), tm!.get(name), mm!.get(name)];
    if (same(me, oe)) return;
    if (same(te, be)) throw new MissingObject(`${path}${name}`);
    if ([be, oe, te, me].every(entry => !entry || isTree(entry.mode)))
      await onlyItsChanges(reader, objects, be?.hash ?? emptyTree, oe?.hash ?? emptyTree, te?.hash ?? emptyTree, me?.hash ?? emptyTree, `${path}${name}/`);
  }));
};

const commitOf = (reader: ObjectReader, hash: string) => readObject(`commit ${hash.slice(0, 7)}`, () => reader.readCommit(hash));

/** Commits from `tip` back to `base` (exclusive) along first parents, oldest first;
 * undefined when `base` is not among the first `limit`. All-zero `base` takes the whole history. */
const firstParentChain = async (reader: ObjectReader, tip: string, base: string, limit = 200) => {
  const chain: Array<CommitInfo & { readonly hash: string }> = [];
  for (let hash: string | undefined = tip; hash !== base; ) {
    if (!hash) return base === zero ? chain.reverse() : undefined;
    if (chain.length >= limit) return undefined;
    const commit: CommitInfo = await commitOf(reader, hash);
    chain.push({ ...commit, hash });
    hash = commit.parents[0];
  }
  return chain.reverse();
};

const who = (name: string, email: string, at: number) => `${name.replace(/[<>\n]/g, "")} <${email.replace(/[<>\n]/g, "")}> ${at} +0000`;

const commitBody = (tree: string, parent: string, commit: CommitInfo) => {
  return encoder.encode(`tree ${tree}\nparent ${parent}\n` +
    `author ${who(commit.author.name, commit.author.email, commit.authoredAt)}\n` +
    // Deterministic: rebuilding the same commit on the same parent gives the same ID (and run).
    `committer ${who("effect-ci", "effect-ci@users.noreply.invalid", commit.committedAt)}\n\n${commit.message}\n`);
};

export type Rebased =
  | { readonly kind: "rebased"; readonly head: string; readonly objects: ReadonlyMap<string, GitObject> }
  | { readonly kind: "conflict"; readonly path: string }
  | { readonly kind: "not-fast-forward" }
  /** Artifacts didn't have `what`, asked again too: nothing is rebased. */
  | { readonly kind: "unreadable"; readonly what: string };

/** Replay the commits `before..after` on `onto`, one new commit each, but none that `onto` already
 * has: the commit itself, a rebase of it, or its whole change (as `git rebase` does). `head` is
 * `after` when it already is on top of `onto`, and `onto` when nothing is left. */
export const rebase = async (reader: ObjectReader, onto: string, before: string, after: string): Promise<Rebased> => {
  try { return await replay(reader, onto, before, after); }
  catch (error) { if (error instanceof MissingObject) return { kind: "unreadable", what: error.what }; throw error; }
};

const replay = async (reader: ObjectReader, onto: string, before: string, after: string): Promise<Rebased> => {
  const chain = await firstParentChain(reader, after, before);
  if (!chain) return { kind: "not-fast-forward" };
  if (chain.some(commit => commit.hash === onto)) return { kind: "rebased", head: after, objects: new Map() };
  const objects = new Map<string, GitObject>();
  const treeOf = async (hash: string) => hash === zero ? emptyTree : (await commitOf(reader, hash)).treeHash;
  let parent = onto, parentTree = await treeOf(onto), baseTree = await treeOf(before);
  const there = await firstParentChain(reader, onto, before) ?? [];
  const sameWords = (a: CommitInfo, b: CommitInfo) => a.message.trimEnd() === b.message.trimEnd() &&
    who(a.author.name, a.author.email, a.authoredAt) === who(b.author.name, b.author.email, b.authoredAt);
  /** Whether `onto` has `commit`, or a rebase of it: the same author, time and message, and the same change. */
  const has = async (commit: CommitInfo & { readonly hash: string }, from: string) => {
    for (const [at, other] of there.entries()) {
      if (other.hash === commit.hash) return true;
      if (!sameWords(commit, other)) continue;
      const under = at ? there[at - 1]!.treeHash : await treeOf(before);
      const again = await mergeTrees(reader, from, under, commit.treeHash, new Map()).catch(error => { if (error instanceof Conflict) return undefined; throw error; });
      if (again === other.treeHash) return true;
    }
    return false;
  };
  for (const commit of chain) {
    if (await has(commit, baseTree)) { baseTree = commit.treeHash; continue; }
    let tree: string;
    try { tree = await mergeTrees(reader, baseTree, parentTree, commit.treeHash, objects); }
    catch (error) { if (error instanceof Conflict) return { kind: "conflict", path: error.path }; throw error; }
    await onlyItsChanges(reader, objects, baseTree, parentTree, commit.treeHash, tree);
    // Its whole change is there already. One that was empty to begin with stays.
    if (tree === parentTree && commit.treeHash !== baseTree) { baseTree = commit.treeHash; continue; }
    const object: GitObject = { type: "commit", body: commitBody(tree, parent, commit) };
    parent = await objectId(object);
    objects.set(parent, object);
    parentTree = tree;
    baseTree = commit.treeHash;
  }
  return { kind: "rebased", head: parent, objects };
};

const deflate = async (bytes: Uint8Array<ArrayBuffer>) =>
  new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(new CompressionStream("deflate"))).arrayBuffer());

/** A version 2 pack of whole (undeltified) objects. */
export const writePack = async (objects: Iterable<GitObject>) => {
  const list = [...objects];
  const header = new Uint8Array(12);
  header.set(encoder.encode("PACK"));
  new DataView(header.buffer).setUint32(4, 2);
  new DataView(header.buffer).setUint32(8, list.length);
  const entries = await Promise.all(list.map(async object => {
    let size = object.body.length;
    const bytes = [((object.type === "commit" ? 1 : 2) << 4) | (size & 0x0f)];
    size >>= 4;
    while (size > 0) { bytes[bytes.length - 1]! |= 0x80; bytes.push(size & 0x7f); size >>= 7; }
    return concat(Uint8Array.from(bytes), await deflate(object.body));
  }));
  const pack = concat(header, ...entries);
  return concat(pack, await sha1(pack));
};
