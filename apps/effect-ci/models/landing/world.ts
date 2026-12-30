// The host's REAL landing code (merge-queue.ts, artifacts-push.ts, rebase.ts) in an outside world that is all in
// memory: Git storage with real hashes and packs, runs, the host's records, push events that come late, twice or in
// another order, calls that fail, and an Object that dies right after any of them. What an outsider would see is
// written down as the events of ../../domain/landing/landing.ts. It never asks the host what it believes.
import { createHash } from "node:crypto";
import { deflateSync, inflateSync } from "node:zlib";
import { AskedForAQueue, CameToMain, ChecksFailed, ChecksPassed, ChecksStarted, Conflicted, Deployed, HeardItLanded, Landed, LeftMain, MainMoved, Pushed, PushedAround, Refused, theStart } from "../../domain/landing/landing.ts";
import type { Event as Happened } from "./contract.ts";

// Today's code, or another version's: LANDING_SRC is the `src` folder of its checkout.
const src = process.env.LANDING_SRC ?? "../../src";
// Not only the types: the harness answers with less than the real thing does.
const real: any = await import(`${src}/artifacts-push.ts`), { BranchQueue }: any = await import(`${src}/merge-queue.ts`);
/** The host waits a while before it asks again. Nothing here needs that time. */
globalThis.setTimeout = ((work: (...args: unknown[]) => void, _ms?: number, ...args: unknown[]) => setImmediate(work, ...args)) as never;
// The same story always goes the same way: the clock stands still, and hashing and compression don't run on another thread.
Date.now = () => 1_800_000_000_000;
crypto.subtle.digest = async (_, bytes) => new Uint8Array(createHash("sha1").update(new Uint8Array(bytes as ArrayBuffer)).digest()).buffer;
globalThis.CompressionStream = class extends TransformStream<BufferSource, Uint8Array<ArrayBuffer>> {
  constructor() { super({ transform: (bytes, out) => out.enqueue(new Uint8Array(deflateSync(bytes as Uint8Array))) }); }
};
/** The host's log. A story that ends wrong is told by the story, not by it. */
console.info = console.warn = console.error = () => {};

export const zero = "0".repeat(40), main = "refs/heads/main";
const remote = "https://0db135ec469e2f216fcea26426f29755.artifacts.cloudflare.net/git/acme-ci/demo.git";
const never = new Promise<never>(() => {});
const oid = (type: string, body: Buffer) => createHash("sha1").update(`${type} ${body.length}\0`).update(body).digest("hex");

/** One process of the host: a queue's Object, or one step of a Workflow. It may die after its `dieAfter`th outside call. */
class Life {
  calls: string[] = []; dead = false; dieAfter: number | undefined;
  /** Its `at`th outside call fails: before it did anything, or after (only its answer is lost). */
  fail: { at: number; how: "before" | "after" } | undefined; failed = "";
  #died!: () => void;
  readonly death = new Promise<"died">(resolve => { this.#died = () => resolve("died"); });
  async io<A>(name: string, effect: () => A): Promise<A> {
    if (this.dead) return never;
    this.calls.push(name);
    const fails = this.fail && this.calls.length === this.fail.at ? this.fail.how : undefined;
    if (fails) { this.fail = undefined; this.failed = `${name} failed${fails === "after" ? ", though it had done it" : ""}`; }
    if (fails === "before") throw Error("Internal error; try again later");
    const result = effect();
    if (fails) { if (result instanceof Promise) result.catch(() => {}); throw Error("Internal error; try again later"); }
    if (result instanceof Promise) result.catch(() => {});
    // What it asked for happened; the answer never comes, and nothing it held in memory is left.
    if (this.dieAfter !== undefined && this.calls.length === this.dieAfter) { this.dead = true; this.#died(); return never; }
    await Promise.resolve();
    return this.dead ? never : result;
  }
}

type Params = { readonly ref: string; readonly revision: string; readonly queue?: { readonly base: string } };
type Event = { readonly before: string; readonly after: string; readonly by: string; delivered: number };
export type Files = Readonly<Record<string, string>>;

/** What the checks and the deploy read: everything but the docs. */
const read = ({ docs: _, ...files }: Files) => JSON.stringify(Object.entries(files).sort());
/** What the checks say of a commit: a file says "broken", or two changes that each pass don't work together. */
export const passes = (files: Files) => !read(files).includes("broken") && !(files.a === "clash" && files.b === "clash");

export class Sim {
  readonly objects = new Map<string, { type: "blob" | "tree" | "commit"; body: Buffer }>();
  readonly refs = new Map<string, string>();
  readonly runs = new Map<string, { params: Params; status: string; asked?: boolean; said?: boolean }>();
  readonly kv = new Map<string, unknown>();
  readonly events: Event[] = [];
  readonly pushes: Array<{ id?: string; name: string; before: string; after: string; file: string; text: string; kind: "queue" | "raw"; outcome?: { landed?: string; error?: string }; told?: string; lines: string[] }> = [];
  #saved: string | undefined;
  #queue: { queue: any; life: Life };
  #time = 1_700_000_000;
  /** What the queue's Object, or the next step of a Workflow, dies after. */
  dieQueue: number | undefined; dieStep: number | undefined;
  /** Which of their next outside calls fails. */
  failQueue: Life["fail"]; failStep: Life["fail"];

  /** Main's ci.ts asks for a queue. Without one, main's own run is the first to check a change, before it deploys it. */
  readonly #hasQueue: boolean;
  /** `empty`: nothing was ever pushed, so there is no main yet. */
  constructor(empty = false, hasQueue = true) {
    this.#hasQueue = hasQueue;
    if (hasQueue) this.facts.push(new AskedForAQueue());
    if (!empty) {
      // It landed and shipped long ago.
      const first = this.commit(zero, { "readme": "hello" }, "A");
      this.refs.set(main, first);
      this.kv.set(`landed:main:${first}`, true);
      this.#passed.add(read(this.files(first))); this.#landedSaid.add(first); this.#started.add(first); this.#shipped.add(first); this.#live = read(this.files(first));
      if (real.landedRunId) this.runs.set(real.landedRunId("demo", "main", first), { params: { ref: main, revision: first }, status: "complete" });
    }
    this.#queue = this.#open();
  }

  // ── What an outsider can see happen ──
  readonly facts: Happened[] = [];
  /** What the domain calls a commit: `search on login on the start`. */
  idOf(commit: string | undefined): string { return !commit || commit === zero || this.changeOf(commit) === "A" ? theStart : `${this.changeOf(commit)} on ${this.idOf(this.#commitOf(commit)!.parents[0])}`; }
  changeOf(commit: string) { return this.#commitOf(commit)!.message.trim(); }
  /** Everything that passed so far, and what is live: a commit that changes nothing of it needs no run. */
  readonly #passed = new Set<string>(); readonly #landedSaid = new Set<string>(); #live = "";
  #checked(commit: string, found: "its checks still run" | "it passed" | "it did not pass") {
    // Once it landed, checking it again changes nothing about how it got there.
    if (this.#landedSaid.has(commit) && this.#hasQueue) return;
    if (found === "it passed") this.#passed.add(read(this.files(commit)));
    this.facts.push(new (found === "it passed" ? ChecksPassed : found === "it did not pass" ? ChecksFailed : ChecksStarted)({ commit: this.idOf(commit) }));
  }
  readonly #started = new Set<string>(); readonly #shipped = new Set<string>();
  /** Main's own run of it can deploy once it started and the host has written down that the commit landed: that record gives the token. */
  #ship(commit: string, started = true) {
    if (started) this.#started.add(commit);
    if (this.#shipped.has(commit) || !this.#started.has(commit) || !this.kv.get(`landed:main:${commit}`)) return;
    this.#shipped.add(commit); this.#live = read(this.files(commit));
    this.facts.push(new Deployed({ commit: this.idOf(commit) }));
  }
  /** Main's own run of it starts, or its checks end. */
  #mains(commit: string, now: "starts" | "it passed" | "it did not pass") {
    if (this.#hasQueue) { if (now === "starts") this.#ship(commit); return; }
    if (this.#shipped.has(commit)) return;
    this.#checked(commit, now === "starts" ? "its checks still run" : now);
    if (now === "it passed") this.#ship(commit);
  }
  /** `before`: where main was. A push of several commits stands on more than its last commit's parent: main was at one of those. */
  #landed(commit: string, before: string) {
    if (this.#landedSaid.has(commit)) return;
    this.#landedSaid.add(commit);
    const was = before === zero || this.chain(commit).includes(before) ? this.#commitOf(commit)!.parents[0] : before;
    // Without a queue that is when Git put it there: no check began before.
    if (!this.#hasQueue) this.#checked(commit, "its checks still run");
    this.facts.push(new Landed({ change: this.changeOf(commit), commit: this.idOf(commit), mainWas: this.idOf(was) }));
  }
  /** Our own three-way merge, not the host's: both sides changed that file since `base`, and not to the same. */
  #conflicts(push: { file: string; text: string; after: string }, onto: string) {
    const base = this.files(this.#commitOf(push.after)!.parents[0] ?? zero)[push.file], theirs = this.files(onto)[push.file];
    return theirs !== base && theirs !== push.text;
  }
    readonly #came: Array<{ at: number; push: Sim["pushes"][number]; after: string }> = [];
  /** Which changes main gained and lost. A commit that carries a change's name and not its content brings nothing. */
  #moved(before: string, after: string) {
    const was = after === zero ? this.chain(before) : before === zero ? [] : this.chain(before), is = after === zero ? [] : this.chain(after);
    for (const commit of was.filter(commit => !is.includes(commit))) this.facts.push(new LeftMain({ change: this.changeOf(commit) }));
    for (const commit of is.filter(commit => !was.includes(commit)).reverse()) {
      const push = this.pushes.find(({ name }) => name === this.changeOf(commit)), parent = this.#commitOf(commit)!.parents[0] ?? zero;
      if (!push) continue;
      if (JSON.stringify(Object.entries({ ...this.files(parent), [push.file]: push.text }).sort()) === JSON.stringify(Object.entries(this.files(commit)).sort())) {
        this.#came.push({ at: this.facts.length, push, after });
        this.facts.push(new CameToMain({ change: push.name, by: "its own push" }));
      }
      // It wrote over somebody's change that it never saw: main has lost that one.
      const lost = this.chain(parent).map(commit => this.pushes.find(({ name }) => name === this.changeOf(commit))).find(other => other?.file === push.file);
      if (lost && this.#conflicts(push, parent)) this.facts.push(new LeftMain({ change: lost.name }));
    }
  }
  /** Whoever pushed it hears the end: we look for ourselves whether what they hear is so. */
  #hear(push: Sim["pushes"][number], { landed, error = "", runId }: { landed?: string; error?: string; runId?: string }) {
    const told = JSON.stringify([landed, error, runId]);
    if (push.told === told) return;
    push.told = told;
    // What it was built on comes along with it, as long as that has not landed. Under all of that is what it was checked on.
    const own = this.chain(push.after).map(commit => this.changeOf(commit)), under = (commit: string) => this.chain(commit).find(one => !own.includes(this.changeOf(one)) || this.#landedSaid.has(one));
    const no = (why: Refused["why"], about: string, on?: string) => this.facts.push(new Refused({ change: push.name, why, about, onTopOf: this.idOf(on) }));
    if (landed) {
      // Main had the same change already, by another push.
      if (this.changeOf(landed) !== push.name && !this.chain(landed).some(commit => this.changeOf(commit) === push.name) && this.files(landed)[push.file] === push.text) this.facts.push(new CameToMain({ change: push.name, by: "another push" }));
      this.facts.push(new HeardItLanded({ change: push.name, about: this.idOf(landed), onTopOf: this.idOf(under(landed)) }));
    } else if (runId) { const { revision } = this.runs.get(runId)!.params; no("its checks failed", this.idOf(revision), under(revision)); }
    else if (error.startsWith("conflicts with")) {
      const onto = [...this.objects].find(([hash, { type }]) => type === "commit" && error.includes(`(${hash.slice(0, 7)})`))![0], id = `${push.name} on ${this.idOf(onto)}`;
      if (this.pushes.some(each => own.includes(each.name) && this.#conflicts(each, onto))) this.facts.push(new Conflicted({ commit: id }));
      no("it conflicts with main", id, onto);
      // Any other answer is one that nobody should get: about main itself, whose checks never failed.
    } else no("its checks failed", this.idOf(this.head));
  }

  // ── Git ──
  #put(type: "blob" | "tree" | "commit", body: Buffer) { const hash = oid(type, body); this.objects.set(hash, { type, body }); return hash; }
  commit(parent: string, changes: Files, name: string): string {
    const files = { ...(parent === zero ? {} : this.files(parent)), ...changes };
    const tree = this.#put("tree", Buffer.concat(Object.keys(files).sort().map(path => Buffer.concat([Buffer.from(`100644 ${path}\0`), Buffer.from(this.#put("blob", Buffer.from(files[path]!)), "hex")]))));
    const who = `ada <ada@example.invalid> ${++this.#time} +0000`;
    const hash = this.#put("commit", Buffer.from(`tree ${tree}\n${parent === zero ? "" : `parent ${parent}\n`}author ${who}\ncommitter ${who}\n\n${name}\n`));
    return hash;
  }
  readonly #commits = new Map<string, ReturnType<Sim["_parse"]>>();
  #commitOf(hash: string) { if (!this.#commits.has(hash) && this.objects.has(hash)) this.#commits.set(hash, this._parse(hash)); return this.#commits.get(hash) ?? null; }
  _parse(hash: string) {
    const found = this.objects.get(hash);
    if (found?.type !== "commit") return null;
    const text = found.body.toString(), who = (role: string) => text.match(new RegExp(`^${role} (.*) <(.*)> (\\d+) `, "m"))!;
    return { treeHash: text.match(/^tree (\S+)/m)![1]!, parents: [...text.matchAll(/^parent (\S+)/gm)].map(match => match[1]!).filter(parent => parent !== zero), message: text.slice(text.indexOf("\n\n") + 2),
      author: { name: who("author")[1]!, email: who("author")[2]! }, authoredAt: Number(who("author")[3]), committedAt: Number(who("committer")[3]) };
  }
  #treeOf(hash: string) {
    const body = this.objects.get(hash)?.body;
    if (!body) return null;
    const entries: Array<{ name: string; mode: string; hash: string }> = [];
    for (let at = 0; at < body.length;) {
      const end = body.indexOf(0, at), [mode, name] = body.subarray(at, end).toString().split(" ") as [string, string];
      entries.push({ name, mode, hash: Buffer.from(body.subarray(end + 1, end + 21)).toString("hex") });
      at = end + 21;
    }
    return entries;
  }
  readonly #files = new Map<string, Record<string, string>>();
  files(commit: string): Record<string, string> { if (!this.#files.has(commit)) this.#files.set(commit, this.#read(commit)); return this.#files.get(commit)!; }
  #read(commit: string): Record<string, string> { return commit === zero ? {} : Object.fromEntries((this.#treeOf(this.#commitOf(commit)!.treeHash) ?? []).map(({ name, hash }) => [name, this.objects.get(hash)!.body.toString()])); }
  /** Newest first. */
  chain(commit: string): string[] { const all: string[] = []; for (let at: string | undefined = commit; at && at !== zero; at = this.#commitOf(at)?.parents[0]) all.push(at); return all; }
  /** For people: `C`, or `C'` for the host's own rebase of it. */
  name(commit: string) { return commit === zero ? "nothing" : `${this.changeOf(commit)}${this.pushes.some(({ after }) => after === commit) || this.changeOf(commit) === "A" ? "" : "'"}`; }

  /** Storage's receive-pack: it stores the pack, then moves one ref when it is still where the caller says. */
  #receive(body: Uint8Array, by: string) {
    const bytes = Buffer.from(body), [before, after, ref] = bytes.subarray(4, bytes.indexOf(0)).toString().split(" ") as [string, string, string];
    let at = bytes.indexOf("PACK");
    if (at >= 0) {
      const count = bytes.readUInt32BE(at + 8);
      at += 12;
      for (let n = 0; n < count; n++) {
        const type = (bytes[at]! >> 4) & 7;
        while (bytes[at++]! & 0x80);
        const { buffer, engine } = inflateSync(bytes.subarray(at), { info: true } as never) as unknown as { buffer: Buffer; engine: { bytesWritten: number } };
        this.#put(type === 1 ? "commit" : "tree", buffer);
        at += engine.bytesWritten;
      }
      // As Git: a branch never moves to a commit whose parent isn't there.
      const parent = after === zero ? undefined : this.objects.get(after)?.body.toString().match(/^parent (\S+)/m)?.[1];
      if (parent && !this.objects.has(parent)) return `unpack ok\nng ${ref} missing necessary objects\n`;
    }
    const ok = (this.refs.get(ref) ?? zero) === before;
    if (ok) this.move(ref, after, by);
    return ok ? `unpack ok\nok ${ref}\n` : `unpack ok\nng ${ref} stale ref\n`;
  }
  move(ref: string, after: string, by: string) {
    const before = this.refs.get(ref) ?? zero;
    if (after === zero) this.refs.delete(ref); else this.refs.set(ref, after);
    if (ref !== main) return;
    if (by !== "a person" && after !== zero && !this.chain(before).includes(after)) this.#landed(after, before);
    this.facts.push(new MainMoved({ to: this.idOf(after) }));
    this.#moved(before, after);
    if (after !== zero) this.events.push({ before, after, by, delivered: 0 });
  }

  readonly #tokens = new Map<string, Life>();
  /** Storage's receive-pack over HTTP: the token says which process asked. */
  async fetch({ headers, body }: { headers: { authorization: string }; body: Uint8Array }) {
    const life = this.#tokens.get(headers.authorization.replace("Bearer ", ""))!;
    return life.io("storage.push", () => new Response(this.#receive(body, "the host")));
  }

  // ── What the host's code sees ──
  #world(life: Life) {
    const artifacts = {
      info: () => life.io("artifacts.info", () => ({ remote, defaultBranch: "main" })),
      log: ({ ref }: { ref: string }) => life.io("artifacts.log", () => { const hash = this.refs.get(ref.startsWith("refs/") ? ref : `refs/heads/${ref}`); return hash ? [{ hash }] : []; }),
      readCommit: (hash: string) => life.io("artifacts.readCommit", () => this.#commitOf(hash)),
      readTree: (hash: string) => life.io("artifacts.readTree", () => this.#treeOf(hash)),
      readBlob: (hash: string) => life.io("artifacts.readBlob", () => new Response(new Uint8Array(this.objects.get(hash)!.body))),
      createToken: () => life.io("artifacts.createToken", () => { const token = `t${this.#tokens.size}`; this.#tokens.set(token, life); return { plaintext: token }; }),
      revokeToken: () => life.io("artifacts.revokeToken", () => true),
      [Symbol.dispose]() {},
    };
    const environment = { ARTIFACTS: { get: () => life.io("artifacts.get", () => artifacts) }, EFFECT_CI_ARTIFACTS_NAMESPACE: "acme-ci" };
    const workflow = {
      create: ({ id, params }: { id: string; params: Params }) => life.io("workflow.create", () => {
        if (this.runs.has(id)) return Promise.reject(Error("instance.already_exists"));
        this.runs.set(id, { params, status: "running" });
        if (params.queue) this.#checked(params.revision, "its checks still run"); else if (params.ref === main) this.#mains(params.revision, "starts");
        return undefined;
      }),
      get: (id: string) => life.io("workflow.get", () => { const run = this.runs.get(id); return run ? { status: () => life.io("workflow.status", () => ({ status: run.status, ...(run.status === "complete" ? { output: {} } : {}) })) } : Promise.reject(Error("instance.not_found")); }),
    };
    const { kv } = this, record = <A>(name: string, effect: () => A) => life.io(`host.${name}`, effect);
    const index = {
      runFor: (_: string, key: string) => record("runFor", () => kv.get(`run:${key}`)),
      setRunFor: (_: string, key: string, id: string) => record("setRunFor", () => void kv.set(`run:${key}`, id)),
      recordHostMove: (_: string, branch: string, before: string, after: string) => record("recordHostMove", () => void kv.set(`move:${branch}:${before}:${after}`, true)),
      forgetHostMove: (_: string, branch: string, before: string, after: string) => record("forgetHostMove", () => void kv.delete(`move:${branch}:${before}:${after}`)),
      takeHostMove: (_: string, branch: string, before: string, after: string) => record("takeHostMove", () => kv.delete(`move:${branch}:${before}:${after}`)),
      setPendingMerge: (_: string, revision: string, merge: unknown) => record("setPendingMerge", () => void kv.set(`pending:${revision}`, merge)),
      pendingMerge: (_: string, revision: string) => record("pendingMerge", () => kv.get(`pending:${revision}`)),
      takePendingMerge: (_: string, revision: string) => record("takePendingMerge", () => { const merge = kv.get(`pending:${revision}`); kv.delete(`pending:${revision}`); return merge; }),
      landed: (_: string, branch: string, revision: string) => record("landed", () => kv.get(`landed:${branch}:${revision}`) === true),
      setLanded: (_: string, branch: string, revision: string) => record("setLanded", () => { kv.set(`landed:${branch}:${revision}`, true); this.#landed(revision, zero); this.#ship(revision, false); }),
      // The names before #708: the last commit the host set the branch to.
      hostMoved: (_: string, branch: string) => record("hostMoved", () => kv.get(`moved:${branch}`)),
      setHostMoved: (_: string, branch: string, revision: string) => record("setHostMoved", () => void kv.set(`moved:${branch}`, revision)),
      landings: () => record("landings", () => []), answeredBy: () => record("answeredBy", () => undefined), setAnswered: () => record("setAnswered", () => undefined),
      startPlan: () => record("startPlan", () => undefined), budgetNotice: () => record("budgetNotice", () => ({ lines: [] })),
    };
    /** No check reads what this commit changes, or main's deploy doesn't: an earlier run answers it. */
    const answered = async ({ revision, queue }: { revision: string; queue?: unknown }, wanted?: Promise<boolean>) => {
      if (wanted && !await wanted) return undefined;
      return life.io("host.answered", () => {
        const same = read(this.files(revision));
        if (queue ? !this.#passed.has(same) : this.#live !== same) return undefined;
        if (queue) this.#checked(revision, "it passed"); else { if (!this.#hasQueue) this.#checked(revision, "it passed"); this.#ship(revision); }
        return { run: "earlier", commit: revision };
      });
    };
    return { environment, workflow, index, answered };
  }
  #open() {
    const life = new Life(), world = this.#world(life);
    const queue = new BranchQueue({ ...world, repo: "demo", branch: "main", settings: async () => this.#hasQueue ? {} : undefined, later: () => {}, pollTickMs: 1e9 }, {
      load: () => life.io("load", () => this.#saved && JSON.parse(this.#saved)),
      save: (state: unknown) => life.io("save", () => { this.#saved = JSON.stringify(state); }),
    });
    return { queue, life };
  }
  /** `work` with the queue's Object. When it dies, a new one opens from what was saved. */
  async #withQueue<A>(work: (queue: any) => Promise<A>): Promise<A | "died"> {
    const { queue, life } = this.#queue;
    if (this.dieQueue !== undefined) { life.dieAfter = life.calls.length + this.dieQueue; this.dieQueue = undefined; }
    if (this.failQueue) { life.fail = { at: life.calls.length + this.failQueue.at, how: this.failQueue.how }; this.failQueue = undefined; }
    // Whoever called an Object whose call failed asks again: a Git client, or the alarm.
    const result = await Promise.race([work(queue).catch((error: unknown) => { if (life.failed) return "died" as const; throw error; }), life.death]);
    if (life.failed) { this.last = life.failed; life.failed = ""; if (!life.dead) return result; }
    if (result === "died") { this.last = life.calls.at(-1)!; this.#queue = this.#open(); }
    return result;
  }
  last = "";
  /** One step of a Workflow: when it dies, the platform runs it again from its start. */
  async #step<A>(work: (world: any) => Promise<A>): Promise<A | undefined> {
    for (let attempt = 0; ; attempt++) {
      const life = new Life();
      if (attempt === 0) { life.dieAfter = this.dieStep; this.dieStep = undefined; life.fail = this.failStep; this.failStep = undefined; }
      try {
        const result = await Promise.race([work(this.#world(life)), life.death]);
        if (life.failed) this.last = life.failed;
        if (result !== "died") return result as A;
        this.last = life.calls.at(-1)!;
      } catch { if (life.failed) this.last = life.failed; if (attempt > 3) return undefined; }
    }
  }

  // ── What happens to the host ──
  get head() { return this.refs.get(main) ?? zero; }
  /** Somebody pushes a commit to main through the host: `ci push`, or Git. `on`: what they built it on. */
  async push(name: string, file: string, text: string, on = this.head, before = on) {
    const after = this.commit(on, { [file]: text }, name), push: Sim["pushes"][number] = { name, before, after, file, text, kind: "queue", lines: [] };
    this.pushes.push(push);
    // The Git endpoint refuses a force push to main before the queue hears of it (git-endpoint.ts gate).
    if (before !== zero && !this.chain(after).includes(before)) Object.assign(push, { outcome: { error: "not a fast-forward of main" } });
    else { this.facts.push(new Pushed({ change: name })); await this.#enqueue(push); }
    return after;
  }
  async #enqueue(push: Sim["pushes"][number]) {
    // Its Git client is told nothing until the queue has it: a dead Object is asked again (git-endpoint.ts retryInternal).
    for (let tries = 0; tries < 3; tries++) {
      const queued = await this.#withQueue(queue => queue.enqueue({ before: push.before, after: push.after }));
      if (queued !== "died") { push.id = (queued as { id: string }).id; return; }
    }
  }
  /** A plain `git push` straight to storage, past the host. */
  raw(name: string, file: string, text: string) {
    const before = this.head, after = this.commit(before, { [file]: text }, name);
    this.pushes.push({ name, before, after, file, text, kind: "raw", lines: [] });
    this.facts.push(new PushedAround({ change: name }));
    this.move(main, after, "a person");
  }
  async deliver(index: number) {
    const event = this.events[index]!;
    event.delivered++;
    const body = { type: "cf.artifacts.repo.pushed", source: { namespace: "acme-ci", repoName: "demo" }, payload: { ref: main, before: event.before, after: event.after } };
    await this.#step(({ environment, workflow, index }) => real.dispatchArtifactsPush(body, environment, workflow, index));
  }
  /** What a scene says of the checks of a change, by commit, and which ask a person. Otherwise its files say it. */
  readonly ends = new Map<string, (commit: string) => "passed" | "failed" | "stopped">(); readonly asks = new Set<string>();
  /** A run's checks end. One with a question waits first, until somebody says yes. It speaks before its instance reads complete, as on Cloudflare. */
  async finish(id: string) {
    const run = this.runs.get(id)!, files = this.files(run.params.revision), queue = run.params.queue, commit = this.idOf(run.params.revision);
    const end = this.ends.get(this.changeOf(run.params.revision))?.(commit) ?? (passes(files) ? "passed" : "failed"), passed = end === "passed";
    if (queue && !run.asked && (read(files).includes("ask") || commit.split(" on ").some(change => this.asks.has(change)))) { run.asked = true; run.status = "waiting"; return "asks a question, and waits"; }
    if (end === "stopped") { this.stop(id); return "is stopped by somebody"; }
    run.said = true;
    if (queue) this.#checked(run.params.revision, passed ? "it passed" : "it did not pass"); else if (run.params.ref === main) this.#mains(run.params.revision, passed ? "it passed" : "it did not pass");
    if (passed && queue && this.kv.has(`pending:${run.params.revision}`)) await this.#step(({ environment, workflow, index }) => real.landPendingMerge(environment, index, "demo", run.params.revision, workflow, run.params));
    if (queue && passed) await this.#withQueue(async opened => { opened.passed?.(id); await opened.tick(true); });
    this.#closing.push(() => { run.status = passed ? "complete" : "errored"; });
    return passed ? "passes" : "fails";
  }
  /** Runs that have said their last word, and whose instance doesn't read complete yet. */
  #closing: Array<() => void> = [];
  /** Somebody stops a run in Cloudflare's dashboard: it is a no, and the run tells nobody. */
  stop(id: string) {
    const run = this.runs.get(id)!;
    if (run.params.queue) this.#checked(run.params.revision, "it did not pass"); else if (run.params.ref === main) this.#mains(run.params.revision, "it did not pass");
    run.said = true; run.status = "terminated";
  }
  /** The alarm of the queue's Object. */
  async tick() { await this.#withQueue(queue => queue.tick(true)); for (const close of this.#closing.splice(0)) close(); }
  running() { return [...this.runs].filter(([, run]) => !run.said && (run.status === "running" || run.status === "waiting")).map(([id]) => id); }
  undelivered() { return this.events.flatMap((event, index) => event.delivered ? [] : [index]); }
  /** How many outside calls the queue's Object makes in `work`. */
  calls() { return this.#queue.life.calls; }

  /** Everybody who pushed through the host asks how it went. */
  async hear() {
    for (const push of this.pushes) if (push.id) {
      const status = await this.#withQueue(queue => queue.poll(push.id, push.lines.length)) as { lines: string[]; done?: { landed?: string; error?: string; runId?: string } };
      push.lines.push(...status.lines);
      if (status.done) this.#hear(push, status.done);
      if (status.done) push.outcome = status.done;
    }
  }
  /** Nothing new happens; everything that is under way ends. */
  async settle() {
    for (let round = 0; round < 60; round++) {
      const events = this.undelivered(), runs = this.running();
      for (const event of events) await this.deliver(event);
      for (const id of runs) await this.finish(id);
      await this.tick();
      await this.hear();
      if (!this.undelivered().length && !this.running().length && !this.#closing.length && this.pushes.every(push => !push.id || push.outcome)) break;
    }
    // Whose push brought it, one can tell once everybody has heard: somebody else's, when that one hears that this commit landed, and its own author doesn't.
    for (const { at, push, after } of this.#came) if (push.outcome && !push.outcome.landed && this.pushes.some(other => other.outcome?.landed === after)) this.facts[at] = new CameToMain({ change: push.name, by: "another push" });
  }
}
