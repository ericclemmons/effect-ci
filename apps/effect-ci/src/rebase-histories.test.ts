// The host's rebase over random histories, with one wrong answer from Artifacts in each: a listing it says it
// doesn't have, an empty one, or one with an entry missing. Asked again, the commit is the one it always was.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { rebase, type CommitInfo, type Rebased, type TreeEntry } from "./rebase.ts";

type Files = ReadonlyMap<string, string>;
const sha = (type: string, body: Buffer) => createHash("sha1").update(`${type} ${body.length}\0`).update(body).digest("hex");
const paths = ["r", "a/x", "a/y", "a/b/z", "a/b/w", "c/q", "c/d/e", "f"];

test("one wrong listing never changes the rebased commit, in random histories", async t => {
  // No real waits between the reads.
  t.mock.method(globalThis, "setTimeout", (run: () => void) => { queueMicrotask(run); return 0; });
  let seed = Number(process.env.SEED ?? 1);
  const random = (below: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor(seed / 2147483648 * below); };
  const trees = new Map<string, ReadonlyArray<TreeEntry>>(), commits = new Map<string, CommitInfo>();
  const put = (files: Files): string => {
    const folders = new Map<string, Map<string, string>>(), entries: TreeEntry[] = [];
    for (const [path, content] of files) {
      const slash = path.indexOf("/"), folder = path.slice(0, slash);
      if (slash < 0) entries.push({ name: path, mode: "100644", hash: sha("blob", Buffer.from(content)) });
      else folders.set(folder, (folders.get(folder) ?? new Map<string, string>()).set(path.slice(slash + 1), content));
    }
    for (const [name, inside] of folders) entries.push({ name, mode: "40000", hash: put(inside) });
    const key = (entry: TreeEntry) => Buffer.from(entry.mode === "40000" ? `${entry.name}/` : entry.name);
    entries.sort((a, b) => Buffer.compare(key(a), key(b)));
    const hash = sha("tree", Buffer.concat(entries.flatMap(entry => [Buffer.from(`${entry.mode} ${entry.name}\0`), Buffer.from(entry.hash, "hex")])));
    trees.set(hash, entries);
    return hash;
  };
  let count = 0;
  const commit = (files: Files, parent?: string) => {
    const at = ++count, hash = sha("commit", Buffer.from(String(at)));
    commits.set(hash, { treeHash: put(files), parents: parent ? [parent] : [], message: `m${at}`, author: { name: "a", email: "a" }, authoredAt: at, committedAt: at });
    return hash;
  };
  const edited = (files: Files): Files => {
    const next = new Map(files);
    for (let left = 1 + random(2); left > 0; left--) {
      const path = paths[random(paths.length)]!;
      if (random(3) === 0) next.delete(path); else next.set(path, String(random(4)));
    }
    return next;
  };
  const from = (files: Files, tip: string) => {
    for (let left = 1 + random(2); left > 0; left--) tip = commit(files = edited(files), tip);
    return tip;
  };
  const said = (result: Rebased) => result.kind === "rebased" ? result.head : JSON.stringify(result);
  let tried = 0;
  for (let round = 0; round < 1000; round++) {
    trees.clear();
    commits.clear();
    const first = new Map(paths.filter(() => random(4) > 0).map(path => [path, "0"]));
    if (!first.size) first.set("r", "0");
    const base = commit(first), ours = from(first, base), theirs = from(first, base);
    let reads = 0;
    const good = { readTree: async (hash: string) => { reads++; return trees.get(hash) ?? null; }, readCommit: async (hash: string) => commits.get(hash) ?? null };
    const right = await rebase(good, ours, base, theirs), total = reads;
    assert.notEqual(right.kind, "unreadable", `seed ${seed}`);
    if (!total) continue;
    for (const [fault, wrong] of Object.entries<(entries: ReadonlyArray<TreeEntry>) => ReadonlyArray<TreeEntry> | null>({
      missing: () => null, empty: () => [], short: entries => { const dropped = random(entries.length); return entries.filter((_, index) => index !== dropped); },
    })) {
      const at = random(total);
      let read = 0;
      const result = await rebase({ ...good, readTree: async hash => { const entries = (await good.readTree(hash))!; return read++ === at ? wrong(entries) : entries; } }, ours, base, theirs);
      assert.equal(said(result), said(right), `${fault}, round ${round}`);
      tried++;
    }
  }
  assert.ok(tried > 1000, String(tried));
});
