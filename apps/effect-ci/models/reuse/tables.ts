// Plays the tables of ../../domain/reuse on the host's real code: each row in all its places.
import { generateKeyPairSync } from "node:crypto";
import type { Check, Reader, whatChanged, whoseWord } from "../../domain/reuse/scenes.ts";
import { issueHostReceipts, queueNamespace, reuseNamespacesOf, trustedEvidence } from "../../src/check-receipts.ts";
import { world, type Did, type How, type Place } from "./host.ts";
import { main, url, type Files, type Options } from "./world.ts";

/** How a row is set up: the check, what the other commit has, and what is different on the host by then. */
interface Setup { readonly check?: Options; readonly other?: Files; readonly host?: object; readonly later?: number; readonly fails?: boolean }
const id = { answers: { "its commit": "", "nothing more": "" } }, secret = { first: { secrets: ["TOKEN"] } };

const changed: Readonly<Record<(typeof whatChanged)[number]["different"], Setup>> = {
  "nothing, it is an empty commit": {},
  "a file the check didn't read": { other: { "README.md": "2" } },
  "nothing, but a month went by": { later: 30 * 24 * 60 * 60 * 1000 },
  "a file it read": { other: { "app.txt": "v2" } },
  "a file it looked for in vain is there now": { check: { trace: { reads: ["config.json"] } }, other: { "config.json": "{}" } },
  "a folder it listed has one more file": { check: { trace: { readDirs: [""] } }, other: { "new.txt": "1" } },
  "the image it runs in": { check: { image: true }, other: { Dockerfile: "node:26" } },
  "nothing, but the host's Effect CI was updated": { host: { EFFECT_CI_CLI_VERSION: "9.9.9" } },
  "nothing, but the check's secret has a new value": { check: secret, host: { EFFECT_CI_SECRET_TOKEN: JSON.stringify({ value: "two", hosts: ["api.example.com"] }) } },
};

const reads: Readonly<Record<NonNullable<Check["reads"]>, Options>> = {
  "the commit's history": { names: ["EFFECT_CI_REVISION"], trace: { ...id, reads: [".git/logs/HEAD"] } },
  "which branch it is on": { names: ["GITHUB_REF"], trace: id },
  "whether a push or the queue started it": { names: ["EFFECT_CI_EVENT"], trace: id },
  "nobody knows what": { trace: { incomplete: "it can't be watched" } },
};
const after: Readonly<Record<NonNullable<Check["comesAfter"]>, Options>> = {
  "a step that is given a secret": { login: true },
  "a deploy, which only main runs": { login: "on main" },
};
const setupOf = (check: Check): Setup => ({ fails: check.passed === false, check: {
  // One that is given a secret may ship under the commit's id: it is enough that it asks for it.
  ...(check.uses ? { trace: id, ...(check.isGiven ? {} : { names: ["EFFECT_CI_REVISION"] }) } : {}), ...(check.reads ? reads[check.reads] : {}), ...(check.isGiven ? secret : {}),
  ...(check.asks ? { asks: "test" } : {}), ...(check.comesAfter ? after[check.comesAfter] : {}), ...(check.marked ? { always: true } : {}),
} });

type Then = (typeof whatChanged)[number]["again"] | "reused, in a run" | "runs on main" | "runs twice";
const asOne = (did: ReadonlyArray<Did>): Then => {
  const ran = did.filter((one) => one === "ran").length;
  return ran > 1 ? "runs twice" : ran ? did.length > 1 && did[0] !== "ran" ? "runs on main" : "runs" : did.includes("reused, in a run") ? "reused, in a run" : "reused";
};
/** Where the check passed first. */
const passedOn: Readonly<Record<Place, "her branch" | "main">> = { again: "her branch", bob: "her branch", asItIs: "her branch", asNew: "her branch", fromMain: "main", next: "main" };

/** What the check does in one place, in a world of its own. */
const playIn = async (place: Place, { check = {}, other = {}, host = {}, later = 0, fails = false }: Setup, { early, queue = true }: How & { readonly queue?: boolean }) => {
  const own: Files = check.image ? { Dockerfile: "node:24" } : {}, now = Date.now;
  const { commit, pushes, lands, hold, environment } = world({ ...check, queue, early }), first = commit(own), then = place === "asItIs" ? first : commit({ ...own, ...other });
  await lands(commit({ ...own, "app.txt": "v0" }));
  if (fails) hold(first, "test").release(true);
  await (passedOn[place] === "main" ? lands(first) : pushes("ada", first));
  Object.assign(environment, host);
  if (later) Date.now = () => now() + later;
  try { return asOne(await (place === "again" ? pushes("ada", then) : place === "bob" || place === "fromMain" ? pushes("bob", then) : lands(then, place === "asNew" ? first : undefined))); }
  finally { Date.now = now; }
};
/** A row: what it does in each of `places`. All at once, except where the clock moves: there is only one. */
const play = async (setup: Setup, places: ReadonlyArray<Place>, how: How & { readonly queue?: boolean }) => {
  const answers: Array<readonly [Place, Then]> = [], one = async (place: Place) => [place, await playIn(place, setup, how)] as const;
  if (setup.later) for (const place of places) answers.push(await one(place)); else answers.push(...await Promise.all(places.map(one)));
  return Object.fromEntries(answers);
};
export const playChanged = (different: (typeof whatChanged)[number]["different"], places: ReadonlyArray<Place>, how: How) => play(changed[different], places, how);
export const playCheck = (check: Check, places: ReadonlyArray<Place>, how: How & { readonly queue?: boolean }) => play(setupOf(check), places, how);

// ── Whose word counts ───────────────────────────────────────────────────────

const key = { EFFECT_CI_RECEIPT_KEY: JSON.stringify(generateKeyPairSync("ed25519").privateKey.export({ format: "jwk" })), EFFECT_CI_ARTIFACTS_NAMESPACE: "acme" };
const [one, another] = ["1".repeat(40), "2".repeat(40)] as const;
const readers: ReadonlyArray<Reader> = [
  { run: "main's", commit: "the same", landed: true }, { run: "main's", commit: "the same" }, { run: "main's", commit: "another", landed: true }, { run: "staging's", commit: "the same", landed: true },
  { run: "the queue's", for: "main", commit: "the same" }, { run: "the queue's", for: "main", commit: "another" }, { run: "a branch's", commit: "the same", landed: true },
];
type Word = (typeof whoseWord)[number];
const runOf = (run: Word["saidBy"]["run"], revision: string, base = "main") => ({ trigger: "remote", repository: url, revision, ...{
  "the queue's": { ref: `refs/effect-ci/queue/${base}/${revision}`, queue: { base } }, "a branch's": { ref: "refs/heads/ada" }, "main's": { ref: main }, "staging's": { ref: "refs/heads/staging" }, "by hand": { ref: main, force: true },
}[run] });
/** Who takes the word of that run, of all the runs that come later. */
export const believes = async ({ run, for: base, of }: Word["saidBy"]): Promise<ReadonlyArray<Reader>> => {
  const kept: Array<{ claim: { subject: object } }> = [];
  const exports = { Host: { getByName: () => ({ add: async (_repo: string, _key: string, receipt: (typeof kept)[number]) => { kept.push(receipt); }, forRepository: async () => kept }) } };
  const says = JSON.stringify({ subject: { workflowId: "ci", stepId: "test", task: "test", command: "test", scope: "inputs" }, evidence: { root: ".", inputs: {}, env: {}, set: [] } });
  await issueHostReceipts(key, exports, { repository: url }, "a-run", says, reuseNamespacesOf(runOf(run, of ? another : one, base), main, true).own, "image");
  if (of) for (const { claim } of kept) claim.subject = { ...claim.subject, namespace: queueNamespace(one) };
  const believers: Reader[] = [];
  for (const reader of readers) if ((await trustedEvidence(key, exports, { repository: url }, reuseNamespacesOf(runOf(reader.run, reader.commit === "the same" ? one : another, reader.for), main, reader.landed === true), "image")).length) believers.push(reader);
  return believers;
};
