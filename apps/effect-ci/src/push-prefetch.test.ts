// What a push changed is fetched for its checks when its run starts (`prefetchRunCheckout`). Real Git pushes through the
// host's Git endpoint and merge queue, a check really checks its commit out through the host's Git proxy, and storage is
// Git's own server. Whatever becomes of that fetch, the check has its own commit's files.
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { registerHooks } from "node:module";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { checkoutBaseline, checkoutPackKey, gitCheckoutRequest, PackFill, pinMainBase, prefetchCheckout, type GitPackCache } from "../../../packages/cloudflare/src/git-checkout-proxy.ts";
import { firstParents, type Answered } from "./artifacts-push.ts";
import { git, listen, setup } from "./git-host.test-support.ts";
import { gitReader } from "./git-reader.test-support.ts";

// As Artifacts: every line of a fetch's answer can carry its band.
process.env.GIT_TEST_SIDEBAND_ALL = "1";
const workers: { exports: Record<string, unknown>; env: Record<string, unknown> } = { exports: {}, env: {} };
Object.assign(globalThis, { prefetchTestWorkers: workers });
registerHooks({ resolve: (specifier, context, next) => specifier === "cloudflare:workers"
  ? { url: "data:text/javascript,export const { exports, env } = globalThis.prefetchTestWorkers; export const waitUntil = () => {};", shortCircuit: true }
  : next(specifier, context) });

const remote = "https://0db135ec469e2f216fcea26426f29755.artifacts.cloudflare.net/git/acme-ci/app.git";
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
/** How far away things are (ms). */
const away = { token: 20, pack: 100, read: 5, store: 1, untilCheck: 0 };
type Fault = "an error" | "cut off" | "no token";
interface Checked { readonly revision: string; readonly head: string; readonly tree: string; readonly baseline: string | undefined }

const start = async (options: { readonly answered?: Answered; readonly checkTakes?: number } = {}) => {
  const checked: Checked[] = [], asks: { who: string; want: string; have: string | undefined }[] = [], tokens = new Set<string>();
  const state: { fault?: Fault | undefined; beforeCheckout?: ((revision: string) => Promise<void>) | undefined; beforeChecks?: ((revision: string) => Promise<void>) | undefined } = {};
  // GitPackStore, in memory.
  const store = () => {
    let pack: Uint8Array | undefined, base: string | undefined, after: Record<string, number> = {};
    const fill = new PackFill({ read: () => pack, write: bytes => { pack = bytes; } });
    const far = <A extends unknown[], B>(work: (...given: A) => B | Promise<B>) => async (...given: A): Promise<B> => { await pause(away.store); return work(...given); };
    return { take: far(() => fill.take()), put: far((bytes: Uint8Array) => fill.put(bytes)), release: far(() => fill.release()), has: far(() => pack !== undefined),
      // At once here, as if a check came later than the ten minutes it is kept.
      pin: far(() => {}), unpin: far(() => { pack = undefined; }), base: far(() => base === undefined ? undefined : { commit: base, after }),
      swapBase: far((commit: string) => { const previous = base; base = commit; after = {}; return previous; }),
      after: far((_kind: string, from: string, commit: string, distance: number) => { if (from === base) after[commit] = distance; }) };
  };
  const stores = new Map<string, ReturnType<typeof store>>();
  const packs = (name: string) => stores.get(name) ?? stores.set(name, store()).get(name)!;
  const cache: GitPackCache = { take: key => packs(key).take(), put: (key, pack) => packs(key).put(pack), release: key => packs(key).release(), has: key => packs(key).has(),
    base: repository => packs(`${repository}:main-base`).base() };
  const parents = async function* (revision: string) { yield* firstParents(gitReader(host.storagePath) as never, revision); };

  // The host's proxy for a check's Git (WorkspaceContainer.gitCheckoutFetch).
  const proxy = createServer(async (incoming, outgoing) => {
    const chunks: Buffer[] = [];
    for await (const chunk of incoming) chunks.push(chunk as Buffer);
    const response = await gitCheckoutRequest(new Request(`http://github-checkout.ci${incoming.url}`, { method: incoming.method ?? "GET",
      headers: Object.entries(incoming.headers).flatMap(([name, value]) => typeof value === "string" ? [[name, value] as [string, string]] : []),
      ...(incoming.method === "POST" ? { body: Buffer.concat(chunks) } : {}) }), remote, "check", fetch, cache);
    outgoing.writeHead(response.status, Object.fromEntries(response.headers));
    outgoing.end(Buffer.from(await response.arrayBuffer()));
  });
  const via = `http://127.0.0.1:${await listen(proxy)}/git/acme-ci/app.git`;
  /** A check's checkout, step by step as WorkspaceContainer's: its own prefetch, the stored base, what came after it, or else the whole commit. */
  let checkouts = 0;
  const checkout = async (revision: string): Promise<Checked> => {
    const directory = join(host.dir, `check-${checkouts++}`);
    execFileSync("git", ["init", "--quiet", directory]);
    const from = (...args: string[]) => promisify(execFile)("git", ["-C", directory, "fetch", "--quiet", "--no-tags", ...args]).then(() => true, () => false);
    const baseline = await checkoutBaseline(remote, revision, parents(revision), cache);
    const ahead = prefetchCheckout(remote, revision, "check", cache, fetch, baseline);
    await state.beforeCheckout?.(revision);
    const delta = baseline !== undefined && await from("--depth=1", via, `${baseline}:refs/effect-ci/baseline`) && await from(via, revision);
    if (!delta) assert.ok(await from("--depth=1", via, revision), "the whole commit");
    git(directory, "checkout", "--quiet", "--force", "FETCH_HEAD");
    git(directory, "fsck", "--no-progress");
    assert.equal(git(directory, "status", "--porcelain"), "");
    await ahead;
    return { revision, head: git(directory, "rev-parse", "HEAD"), tree: git(directory, "write-tree"), baseline: delta ? baseline : undefined };
  };

  const host = await setup({ ...(options.answered ? { answered: options.answered } : {}), checks: async ({ params }) => {
    await pause(away.untilCheck);
    await state.beforeChecks?.(params.revision);
    checked.push(...await Promise.all([checkout(params.revision), checkout(params.revision)]));
    await pause(options.checkTakes ?? 0);
    return true;
  } });
  Object.assign(workers.exports, { GitPackStore: { getByName: packs } });
  // Artifacts under its real address, some way away.
  const { ARTIFACTS } = host.environment, open = ARTIFACTS.get.bind(ARTIFACTS), real = globalThis.fetch;
  ARTIFACTS.get = (async (name: string) => {
    await pause(away.read);
    const repository = await open(name);
    return { ...repository, [Symbol.dispose]() {}, info: async () => { await pause(away.read); return { ...await repository.info(), remote }; },
      readCommit: async (hash: string) => { await pause(away.read); return repository.readCommit(hash); },
      createToken: async (scope: string) => {
        await pause(away.token);
        if (scope === "read" && state.fault === "no token") throw Error("no token today");
        const token = `${scope}-${tokens.size}`;
        tokens.add(token);
        return { plaintext: token };
      } };
  }) as unknown as typeof ARTIFACTS.get;
  Object.assign(workers.env, host.environment);
  globalThis.fetch = (async (input: Request | string, init?: RequestInit) => {
    const request = new Request(input as string, { ...init, ...(init?.body ? { duplex: "half" } : {}) } as RequestInit);
    if (!request.url.startsWith(remote)) return real(request);
    const body = request.method === "POST" ? new Uint8Array(await request.arrayBuffer()) : undefined, who = request.headers.get("authorization")?.replace("Bearer ", "") ?? "";
    assert.ok(who === "check" || tokens.has(who), `asked with ${who}`);
    const pack = request.url.endsWith("/git-upload-pack");
    if (pack) {
      const text = new TextDecoder().decode(body);
      asks.push({ who, want: /want ([0-9a-f]{40})/.exec(text)![1]!, have: /have ([0-9a-f]{40})/.exec(text)?.[1] });
      await pause(away.pack);
    }
    const answer = await real(request.url.replace(remote, host.repository), { method: request.method, headers: request.headers, ...(body ? { body } : {}) });
    if (!pack || who === "check" || !state.fault) return answer;
    const whole = new Uint8Array(await answer.arrayBuffer()), headers = { "content-type": "application/x-git-upload-pack-result" };
    return new Response(state.fault === "an error" ? "0025ERR upload-pack: not our ref abc1230000" : whole.slice(0, whole.length - 30), { headers });
  }) as typeof fetch;
  const treeOf = (revision: string) => host.storageGit("rev-parse", `${revision}^{tree}`);
  return { ...host, state, checked, asks, tokens, packs, cache, treeOf,
    reads: () => [...tokens].filter(token => token.startsWith("read")).length,
    /** Pushes, and waits for what goes on after its answer. */
    send: async (...refspecs: string[]) => { const pushed = await host.push(...refspecs); await pause(300); return pushed; },
    /** Each check of `revision` so far had that commit, with its files. */
    right: (revision: string) => {
      const own = checked.filter(check => check.revision === revision);
      assert.ok(own.length >= 2, `${revision} was checked: ${JSON.stringify(checked)}`);
      for (const check of own) assert.deepEqual([check.head, check.tree], [revision, treeOf(revision)]);
      return own;
    },
    close: async () => { globalThis.fetch = real; proxy.close(); proxy.closeAllConnections(); await host.close(); } };
};

test("a check that asks while the push's fetch still runs gets it: one request for each pack", { timeout: 60_000 }, async () => {
  const host = await start();
  try {
    const main = host.commit("one");
    await host.send("main");
    assert.equal((await host.packs(`${remote}:main-base`).base())?.commit, main, "main's pack is the stored base");
    host.right(main);
    // On the host a check comes ~0.8 s after the push's fetch began. Here nothing keeps them apart, and on a busy machine a
    // check could ask for one of the two first. Given up after 10 s, for what is asserted below to say what is wrong.
    host.state.beforeChecks = async revision => {
      for (const end = Date.now() + 10_000; host.asks.filter(({ want }) => want === revision).length < 2 && Date.now() < end;) await pause(1);
    };
    for (const to of ["main", "feature", "feature"]) {
      host.asks.length = 0;
      const before = host.reads();
      writeFileSync(join(host.work, "other.txt"), `${to} ${before}\n`);
      git(host.work, "add", "."); git(host.work, "commit", "--quiet", "-m", "one of two");
      const pushed = host.commit(`changed for ${to} ${before}`);
      await host.send(`HEAD:${to}`);
      assert.ok(host.right(pushed).every(({ baseline }) => baseline === main), "from the stored base");
      assert.deepEqual(host.asks.map(({ want, have }) => [want, have]), Array(2).fill([pushed, main]), "its two framings, once each");
      assert.ok(host.asks.every(({ who }) => who !== "check"), "by the push, never by a check");
      // Main's base stays, so nothing is asked for when it lands.
      assert.equal(host.reads() - before, 1, "one token for all of it");
      assert.equal(await host.packs(await checkoutPackKey(remote, pushed)).has(), false, "never the whole pack");
    }
  } finally { await host.close(); }
});

for (const fault of ["an error", "cut off", "no token"] as const) test(`the push's fetch fails (${fault}): the checks ask again, and have their files`, { timeout: 60_000 }, async () => {
  const host = await start();
  try {
    host.commit("one");
    await host.send("main");
    for (const to of ["main", "feature"]) {
      host.asks.length = 0;
      host.state.fault = fault;
      const pushed = host.commit(`changed for ${to}`);
      await host.send(`HEAD:${to}`);
      host.right(pushed);
      assert.ok(host.asks.some(({ who, want }) => who === "check" && want === pushed), "a check asked itself");
      // What it left in the store is whole: a later check needs nothing from storage.
      host.asks.length = 0;
      host.state.fault = undefined;
      await prefetchCheckout(remote, pushed, "check", host.cache, fetch, (await host.packs(`${remote}:main-base`).base())?.commit);
      assert.deepEqual(host.asks, [], "the next check reads it from the store");
    }
  } finally { await host.close(); }
});

for (const [when, name] of [["run", "before its run"], ["check", "while its check starts"]] as const) test(`main's base is replaced ${name}: the check has its own commit`, { timeout: 60_000 }, async () => {
  const host = await start();
  try {
    const main = host.commit("one");
    await host.send("main");
    // Another commit becomes the base, and the old one is gone at once.
    git(host.work, "checkout", "--quiet", "-b", "other", main);
    writeFileSync(join(host.work, "landed.txt"), "landed\n");
    git(host.work, "add", "."); git(host.work, "commit", "--quiet", "-m", "landed");
    const landed = git(host.work, "rev-parse", "HEAD");
    await host.send("other");
    git(host.work, "checkout", "--quiet", "main");
    const replace = async () => {
      const base = host.packs(`${remote}:main-base`);
      if ((await base.base())?.commit === landed) return;
      await pinMainBase(remote, landed, "check", host.cache, { pin: key => host.packs(key).pin(), unpin: key => host.packs(key).unpin(),
        swap: (_, commit) => base.swapBase(commit), current: async () => ({ commit: main, after: {} }) }, fetch);
      assert.equal((await base.base())?.commit, landed);
      assert.equal(await host.packs(await checkoutPackKey(remote, main)).has(), false);
    };
    const pushed = host.commit("mine");
    if (when === "check") host.state.beforeCheckout = replace;
    else {
      const { create } = host.workflow;
      host.workflow.create = (async (run: never) => { await replace(); return create(run); }) as typeof create;
    }
    await host.send("HEAD:feature");
    host.right(pushed);
  } finally { await host.close(); }
});

test("a push the queue rebases: its checks have the rebased commit, not the pushed one", { timeout: 60_000 }, async () => {
  const host = await start({ checkTakes: 1500 });
  try {
    const main = host.commit("one");
    await host.send("main");
    writeFileSync(join(host.work, "first.txt"), "first\n");
    git(host.work, "add", "."); git(host.work, "commit", "--quiet", "-m", "first");
    const first = git(host.work, "rev-parse", "HEAD");
    git(host.work, "checkout", "--quiet", "-b", "second", main);
    writeFileSync(join(host.work, "second.txt"), "second\n");
    git(host.work, "add", "."); git(host.work, "commit", "--quiet", "-m", "second");
    const second = git(host.work, "rev-parse", "HEAD");
    const ahead = host.push(`${first}:main`);
    await pause(700);
    const behind = await host.push(`${second}:main`);
    await ahead;
    await pause(300);
    host.right(first);
    const landed = host.storageHead("refs/heads/main")!;
    assert.notEqual(landed, second, behind.output);
    assert.equal(host.storageGit("rev-parse", `${landed}^`), first, "on top of the first");
    host.right(landed);
    assert.deepEqual(host.storageGit("ls-tree", "--name-only", landed).split("\n"), ["file.txt", "first.txt", "second.txt"]);
    assert.deepEqual(host.checked.filter(({ revision }) => revision === second), [], "no check ran on the pushed commit");
  } finally { await host.close(); }
});

test("a push with nothing changed asks for no pack and makes no token to read with", { timeout: 60_000 }, async () => {
  let same = false;
  const host = await start({ answered: async () => same ? { run: "earlier", commit: "e".repeat(40) } as never : undefined });
  try {
    host.commit("one");
    await host.send("main");
    same = true;
    for (const to of ["feature", "main"]) {
      host.asks.length = 0;
      const before = host.reads(), checks = host.checked.length;
      git(host.work, "commit", "--quiet", "--allow-empty", "-m", `empty for ${to}`);
      const pushed = await host.send(`HEAD:${to}`);
      assert.equal(host.storageHead(`refs/heads/${to}`), git(host.work, "rev-parse", "HEAD"), pushed.output);
      assert.equal(host.checked.length, checks);
      assert.deepEqual([host.asks.length, host.reads() - before], [0, 0], to);
    }
  } finally { await host.close(); }
});
