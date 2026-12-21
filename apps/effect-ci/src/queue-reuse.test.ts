// Each queued commit reruns every check, and main's run takes the passes that landed it: the host's real
// run (EffectCIWorkflow) of each candidate, with each check's real supersession in its Container.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { BranchState, branchSupersede, artifactsChanges, runSuperseded } from "../../../packages/cloudflare/src/branch-supersede.ts";
import { run } from "./standalone-run.test-support.ts";

type Entry = { readonly name: string; readonly type: string; readonly mode: string; readonly hash: string };
const sha = (text: string) => createHash("sha1").update(text).digest("hex");

/** An Artifacts repository: each commit is its files. */
const repository = () => {
  const commits = new Map<string, string>(), trees = new Map<string, Entry[]>();
  const tree = (files: Readonly<Record<string, string>>): string => {
    const names = [...new Set(Object.keys(files).map(path => path.split("/")[0]!))].sort();
    const entries = names.map((name): Entry => name in files ? { name, type: "blob", mode: "100644", hash: sha(files[name]!) }
      : { name, type: "tree", mode: "040000", hash: tree(Object.fromEntries(Object.entries(files).filter(([path]) => path.startsWith(`${name}/`)).map(([path, text]) => [path.slice(name.length + 1), text]))) });
    const hash = sha(JSON.stringify(entries));
    trees.set(hash, entries);
    return hash;
  };
  return {
    commit: (files: Readonly<Record<string, string>>) => { const hash = tree(files), id = sha(`${commits.size} ${hash}`); commits.set(id, hash); return id; },
    artifacts: { get: async () => ({ info: async () => ({ defaultBranch: "main" }), log: async () => [],
      readCommit: async (id: string) => commits.has(id) ? { treeHash: commits.get(id) } : null, readTree: async (hash: string) => trees.get(hash) ?? null,
      createToken: async () => ({ plaintext: "read" }), revokeToken: async () => true, [Symbol.dispose]() {} }) } as unknown as Artifacts,
  };
};

const storage = () => {
  const values = new Map<string, unknown>();
  return {
    get: async (key: string) => values.get(key),
    put: async (key: string | object, value?: unknown) => { for (const [name, entry] of typeof key === "string" ? [[key, value] as const] : Object.entries(key)) values.set(name, structuredClone(entry)); },
    delete: async (keys: ReadonlyArray<string>) => { for (const name of keys) values.delete(name); },
    list: async ({ prefix }: { prefix: string }) => new Map([...values].filter(([name]) => name.startsWith(prefix))),
  } as unknown as ConstructorParameters<typeof BranchState>[0];
};

test("a queued commit reruns every check, whatever landed before it: no earlier record decides a landing", async () => {
  const { commit, artifacts } = repository();
  const url = "https://0db135ec469e2f216fcea26426f29755.artifacts.cloudflare.net/git/acme/app.git";
  const branches = new Map<string, BranchState>(), landed: string[] = [];
  const branch = (id: string) => branches.get(id) ?? branches.set(id, Object.assign(new BranchState(storage()), { nudge: async () => {} })).get(id)!;
  let runs = 0;
  /** The queue's run of `revision`, and main's once it landed: the checks that started a Container. */
  const push = async (revision: string, { fails, queue = true }: { readonly fails?: string; readonly queue?: boolean } = {}) => {
    const { started, failure } = await run({ repository: url, revision, ...(queue ? { ref: `refs/effect-ci/queue/main/${revision}`, queue: { base: "main" } } : { ref: "refs/heads/main" }) }, {
      environment: { EFFECT_CI_ARTIFACTS_NAMESPACE: "acme", ARTIFACTS: artifacts },
      store: { landed: async (_repo: string, _branch: string, commit: string) => landed.includes(commit), landings: async () => landed },
      object: (name, id) => name === "Branch" ? branch(id) : undefined,
      onLaunch: async ({ stepId, command, root, cwd, supersede }) => {
        if (!supersede) return;
        const { imageContents, queue } = supersede.context;
        const options = branchSupersede({ namespace: { getByName: branch } as unknown as DurableObjectNamespace, repository: url, ref: supersede.context.ref, revision,
          ...(queue ? { queue } : {}), defaultBranch: "main", changes: artifactsChanges(artifacts, "app"), environment: imageContents })!;
        const folder = stepId.at(-1);
        await runSuperseded({ ...options, subscribe: async () => async () => {} }, { stepId, command, root, cwd, run: supersede.run, commit: supersede.commit,
          execute: async () => ({ exitCode: fails === stepId ? 1 : 0, stdout: "", stderr: "" }), interrupt: async () => {},
          readFile: async (path: string) => path.endsWith(".before") ? "null\n//\n" : JSON.stringify({ exitCode: fails === stepId ? 1 : 0, incomplete: null, reads: [`${root}/check.mjs`, `${root}/${folder}/input.txt`], readDirs: [], writes: [] }) });
      },
    }, `run-${++runs}`);
    assert.equal(failure, undefined, String(failure));
    if (queue && !fails) landed.unshift(revision);
    return started.flatMap(name => name.match(/:step=(.*)$/)?.[1] ?? []);
  };
  const files = { "check.mjs": "", "a/input.txt": "1", "b/input.txt": "1" };
  const first = commit(files);
  assert.deepEqual(await push(first), ["check-a", "check-b"]);
  assert.deepEqual(await push(first, { queue: false }), [], "main's run takes the passes that landed it");
  await push(commit({ ...files, "b/input.txt": "broken" }), { fails: "check-b" });
  const second = commit({ ...files, "b/input.txt": "2" });
  assert.deepEqual(await push(second), ["check-a", "check-b"]);
  assert.deepEqual(await push(second, { queue: false }), []);
  assert.deepEqual(await push(commit({ ...files, "b/input.txt": "2" })), ["check-a", "check-b"], "an empty commit too");
});
