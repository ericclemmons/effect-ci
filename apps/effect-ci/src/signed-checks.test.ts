// A pass signed on someone's machine, with real ssh-keygen signatures and the host's real run.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import * as Effect from "effect/Effect";
import * as CI from "@effect-ci/ci";
import { BranchState } from "../../../packages/cloudflare/src/branch-supersede.ts";
import { statementOf } from "@effect-ci/ci/internal";
import { planProgram } from "./plan-runtime.ts";
import { receiveSigned, signedBy, signedPass, type SignedStore } from "./signed-checks.ts";
import { Host, run } from "./standalone-run.test-support.ts";

const folder = mkdtempSync(join(tmpdir(), "effect-ci-signed-"));
test.after(() => rmSync(folder, { recursive: true, force: true }));
const keyPair = (name: string) => {
  execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", "", "-f", join(folder, name)]);
  return readFileSync(join(folder, `${name}.pub`), "utf8").trim();
};
const sam = keyPair("sam"), eve = keyPair("eve"), tree = "7".repeat(40);
const sign = (by: string, statement: string, namespace = "effect-ci") => ({ statement,
  signature: execFileSync("ssh-keygen", ["-Y", "sign", "-n", namespace, "-f", join(folder, by)], { input: statement, encoding: "utf8", stdio: ["pipe", "pipe", "ignore"] }) });
const passes = (more = {}) => statementOf({ version: 1, repository: "app", tree, machine: "darwin-arm64", checks: ["test"], ...more });
const storage = () => {
  const values = new Map<string, any>();
  return { get: async (key: string) => values.get(key), delete: async (keys: string | string[]) => { for (const key of [keys].flat()) values.delete(key); },
    list: async ({ prefix }: { prefix: string }) => new Map([...values].filter(([key]) => key.startsWith(prefix))),
    put: async (entries: string | object, only?: unknown) => { for (const [key, value] of typeof entries === "string" ? [[entries, only] as const] : Object.entries(entries)) values.set(key, value); } } as any;
};
const hostStore = () => new Host({ storage: storage() }, {}) as SignedStore;

test("a signature counts for its key, its text and effect-ci only", async () => {
  const signed = sign("sam", passes());
  assert.equal(await signedBy(sam, signed), true);
  assert.equal(await signedBy(eve, signed), false, "another key");
  assert.equal(await signedBy(sam, { ...signed, statement: passes({ checks: ["test", "lint"] }) }), false, "another text");
  assert.equal(await signedBy(sam, sign("sam", passes(), "git")), false, "made for a commit");
  for (const signature of ["", "not one", signed.signature.replace(/\n[A-Za-z0-9+/]{20}/, "\n"), signed.signature.replace("U1NIU0lH", "U1NIU0lI")]) assert.equal(await signedBy(sam, { ...signed, signature }), false);
});

test("a pass stands in for its check on its files, in its repository, and only by a trusted key", async () => {
  const store = hostStore(), ask = (more = {}) => signedPass({ store, repo: "app", tree, check: "test", trusted: async () => ({ sam }), ...more });
  await store.addSigned("app", tree, sign("eve", passes()));
  assert.deepEqual(await ask(), { no: "signed, but not by a key main's ci.ts trusts" });
  await store.addSigned("app", tree, sign("sam", passes()));
  assert.deepEqual(await ask(), { by: "sam", machine: "darwin-arm64" });
  assert.deepEqual(await ask({ trusted: async () => undefined }), { no: "signed, but main's ci.ts doesn't trust that" });
  const nobody = { no: "nobody signed a pass of these files" };
  assert.deepEqual(await ask({ tree: "8".repeat(40) }), nobody);
  assert.deepEqual(await ask({ check: "lint" }), nobody);
  // Stored where it doesn't belong, it still says what it is of.
  await store.addSigned("app", "8".repeat(40), sign("sam", passes()));
  assert.deepEqual(await ask({ tree: "8".repeat(40) }), nobody);
  await store.addSigned("other", tree, sign("sam", passes()));
  assert.deepEqual(await ask({ repo: "other" }), nobody);
});

test("the host keeps only what a signed pass of that repository looks like, and forgets the oldest files", async () => {
  const store = hostStore(), send = (body: unknown, repo = "app") => receiveSigned(new Request("https://ci.example.com", { method: "POST", body: typeof body === "string" ? body : JSON.stringify(body) }), repo, store).then(({ status }) => status);
  assert.equal(await send(sign("sam", passes())), 204);
  assert.equal(await send(sign("sam", passes()), "other"), 400);
  for (const body of ["", "{", {}, { statement: passes() }, { statement: "{}", signature: "x" }, { statement: passes(), signature: "x".repeat(5000) }]) assert.equal(await send(body), 400);
  for (let n = 0; n < 200; n++) await store.addSigned("app", n.toString(16).padStart(40, "0"), { statement: passes(), signature: "x" });
  assert.deepEqual(await store.signedFor("app", tree), []);
});

const lint = CI.step("lint", function* () {}), unit = CI.step("test", function* () {}), ship = CI.step("ship", function* () { yield* CI.secret("TOKEN"); });
const workflows: Record<string, CI.Workflow<unknown>> = {
  "nobody": CI.on(["Push"], CI.all([lint, unit, ship])),
  "sam": CI.on(["Push"], CI.all([lint, unit.pipe(Effect.provide(CI.trust({ sam }))), ship.pipe(Effect.provide(CI.trust({ sam })))])),
  "eve": CI.on(["Push"], CI.all([lint, unit.pipe(Effect.provide(CI.trust({ eve }))), ship])),
};
/** A run of a branch whose ci.ts trusts `branch`, on a host whose main trusts `main`. */
const checked = async (main: string, branch: string, signer: string, checks = ["test"], more = {}) => {
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd, encoding: "utf8" }).trim(), cwd = mkdtempSync(join(folder, "repo-"));
  git("init", "-q", "-b", "main"); execFileSync("mkdir", [join(cwd, ".agents")]);
  const commit = (trusts: string) => { writeFileSync(join(cwd, ".agents/ci.ts"), trusts); git("add", "-A"); git("commit", "-qm", "c", "--allow-empty"); return git("rev-parse", "HEAD"); };
  const landed = commit(main), revision = commit(branch), store = hostStore(), files = git("rev-parse", `${revision}^{tree}`);
  await store.addSigned("app", files, sign(signer, passes({ tree: files, checks })));
  const ARTIFACTS = { get: async () => ({ info: async () => ({ defaultBranch: "main" }), log: async () => [], readCommit: async (id: string) => ({ treeHash: git("rev-parse", `${id}^{tree}`), parents: [] }),
    readTree: async (hash: string) => git("ls-tree", hash).split("\n").filter(Boolean).map(line => { const [mode, type, hash, name] = line.split(/\s/); return { mode, type, hash, name }; }),
    readBlob: async (hash: string) => new Blob([git("cat-file", "blob", hash)]), createToken: async () => ({ plaintext: "read" }), [Symbol.dispose]() {} }) };
  const LOADER = { load: () => ({ getEntrypoint: () => ({ plan: async (goals: string[], at: string, event: any, _image: string, read: Record<string, any>, failed: any, name: string) => read[".agents/ci.ts"]
    ? { needed: [], refusals: [], planned: JSON.stringify(await planProgram({ default: workflows[new TextDecoder().decode(read[".agents/ci.ts"].file)]!, lint, test: unit, ship }, goals, at, event, failed, name)) }
    : { needed: [".agents/ci.ts"], refusals: [], planned: "{}" } }) }) };
  const branches = new Map<string, object>(), stateOf = (id: string) => branches.get(id) ?? branches.set(id, Object.assign(new BranchState(storage()), { nudge: async () => {} })).get(id)!;
  const { ends, failure } = await run({ repository: "https://0db135ec469e2f216fcea26426f29755.artifacts.cloudflare.net/git/acme/app.git", ref: "refs/heads/feature", revision, ...more },
    { environment: { ARTIFACTS, LOADER, EFFECT_CI_ARTIFACTS_NAMESPACE: "acme", EFFECT_CI_SECRET_TOKEN: JSON.stringify({ value: "x", hosts: ["api.example.com"] }) },
      object: (name, id) => name === "Branch" ? stateOf(id) : undefined, onLaunch: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      store: { addSigned: store.addSigned.bind(store), signedFor: store.signedFor.bind(store), landings: async () => [landed] } });
  assert.equal(failure, undefined);
  return Object.fromEntries((Object.values(ends) as ReadonlyArray<any>).map(({ check, result, why, unsigned }) => [check, [result, why, unsigned].filter(Boolean).join(": ")]));
};

test("a run takes a trusted pass and runs the rest, and never one of a step that is given a secret", async () => {
  assert.deepEqual(await checked("sam", "sam", "sam", ["test", "lint", "ship"]), { lint: "passed", test: "reused: signed by sam on darwin-arm64", ship: "passed" });
});

test("a branch can't trust its own key: main's ci.ts decides", async () => {
  assert.equal((await checked("nobody", "sam", "sam")).test, "passed: signed, but main's ci.ts doesn't trust that");
  assert.equal((await checked("sam", "eve", "eve")).test, "passed: signed, but not by a key main's ci.ts trusts");
});

test("a project that doesn't trust says nothing about it, and a forced run runs every check", async () => {
  assert.equal((await checked("nobody", "nobody", "sam")).test, "passed");
  assert.equal((await checked("sam", "sam", "sam", ["test"], { force: true })).test, "passed");
});
