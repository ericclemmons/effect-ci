// End to end, on this machine: nothing a run writes outside its Container lets anyone guess a
// variable's value. The real CLI under the real Vite+ runs steps that get a short PIN every way a
// step can: declared by a Vite+ task, bound by CI.env, in an untracked .env.local or secrets.json and in a VITE_
// variable. Then everything stored or sent is searched for the PIN and its plain hashes: the output, the
// report to the host, its receipts, Git notes pushed to a remote, Vite+'s remote cache and Effect CI's cache.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import type { CheckReceipt } from "@effect-ci/ci/input-evidence-match";
import { issueHostReceipts, signReceipt, trustedEvidence } from "./check-receipts.ts";

const bin = fileURLToPath(new URL("../../../packages/cli/src/effect-ci.ts", import.meta.url));
const vitePlus = realpathSync(fileURLToPath(new URL("../../../examples/vite-plus-cache/app/node_modules/vite-plus", import.meta.url)));
const ci = new URL("../../../packages/ci/src/index.ts", import.meta.url).href;
const repository = "https://0123456789abcdef0123456789abcdef.artifacts.cloudflare.net/git/effect-ci/pin.git";
const main = "refs/heads/main";
const pin = "4821-pin", envFile = `PIN=${pin}\n`, secrets = `{"pin":"7${pin}"}\n`;

/** Where the PIN, the whole .env.local, or a plain hash of either appears. */
const found = (places: Readonly<Record<string, Buffer>>) => Object.entries(places).flatMap(([place, bytes]) =>
  Object.entries({ PIN: pin, ".env.local": envFile, "secrets.json": secrets }).flatMap(([name, value]) => {
    const hash = (encoding: "hex" | "base64" | "base64url") => createHash("sha256").update(value).digest(encoding);
    return Object.entries({ value: Buffer.from(value.trim()), bytes: Buffer.from(hash("hex"), "hex"), hex: Buffer.from(hash("hex")),
      base64: Buffer.from(hash("base64").slice(0, 40)), base64url: Buffer.from(hash("base64url").slice(0, 40)) })
      .filter(([, needle]) => bytes.includes(needle)).map(([kind]) => `${place}: ${name} as ${kind}`);
  }));

const files = (directory: string): Record<string, Buffer> => Object.fromEntries(
  readdirSync(directory, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile())
    .map(entry => join(entry.parentPath, entry.name)).map(path => [path, Buffer.concat([Buffer.from(path), readFileSync(path)])]));

test("a short secret can't be guessed from anything a run stores or sends", { timeout: 300_000 }, async t => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "effect-ci-no-value-hashes-")));
  const root = join(base, "project"), remote = join(base, "remote.git"), home = join(base, "home");
  t.after(() => rmSync(base, { recursive: true, force: true }));
  for (const folder of ["src", "scripts", ".agents"]) mkdirSync(join(root, folder), { recursive: true });
  mkdirSync(home);
  const git = (...args: ReadonlyArray<string>) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@localhost", ...args],
    { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 * 1024 * 1024 });
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "pin", private: true, type: "module",
    scripts: { lint: "node scripts/read.js", env: "node scripts/env.js", secrets: "node scripts/secrets.js", kept: "node scripts/look.js out.json", build: "node scripts/copy.js src/app.txt dist/app.txt", built: "node scripts/look.js dist/app.txt", generated: "node scripts/look.js client.json", inherited: "vp run declared" },
    packageManager: "pnpm@12.8.1", devDependencies: { "vite-plus": `link:${vitePlus}` } }));
  writeFileSync(join(root, "vite.config.ts"), `export default { run: { cache: { scripts: true, tasks: true },
  tasks: { declared: { command: "node scripts/read.js", cache: { env: ["PIN"] } } } } }\n`);
  writeFileSync(join(root, "scripts/read.js"), `import { readFileSync } from "node:fs"\nreadFileSync("src/app.txt")\nconsole.log("read", (process.env.PIN ?? "").length)\n`);
  writeFileSync(join(root, "scripts/env.js"), `import { readFileSync } from "node:fs"\nreadFileSync("src/app.txt"); readFileSync(".env.local")\n`);
  writeFileSync(join(root, "scripts/write.js"), `import { writeFileSync } from "node:fs"\nwriteFileSync(process.argv[2] ?? "out.json", process.env.PIN)\n`);
  writeFileSync(join(root, "scripts/copy.js"), `import { readFileSync, writeFileSync } from "node:fs"\nwriteFileSync(process.argv[3] ?? "copy.json", readFileSync(process.argv[2] ?? "out.json"))\n`);
  writeFileSync(join(root, "scripts/secrets.js"), `import { readFileSync } from "node:fs"\nreadFileSync("src/app.txt"); readFileSync("secrets.json")\n`);
  writeFileSync(join(root, "scripts/look.js"), `import { readFileSync } from "node:fs"\nreadFileSync("src/app.txt"); readFileSync(process.argv[2])\n`);
  mkdirSync(join(root, "dist"));
  writeFileSync(join(root, "src/app.txt"), "hello\n");
  writeFileSync(join(root, ".agents/ci.ts"), `import * as CI from ${JSON.stringify(ci)}
const lint = CI.step("lint", function* () { const w = yield* CI.workspace; yield* w.exec("npm run lint") })
const inherited = CI.step("inherited", function* () { const w = yield* CI.workspace; yield* w.exec("npm run inherited") })
const file = CI.step("file", function* () { const w = yield* CI.workspace; yield* w.exec("npm run env") })
const traced = CI.step("traced", function* () { const w = yield* CI.workspace; yield* w.exec("node scripts/env.js") })
const bound = CI.step("bound", function* () {
  const w = yield* CI.workspace
  yield* CI.env("PIN")
  yield* w.exec("node_modules/.bin/vp run --cache declared", { trace: false })
})
// What it writes holds the PIN, and so does what a later step without the secret makes from it.
const write = CI.step("write", function* () { const w = yield* CI.workspace; yield* CI.env("PIN"); yield* w.exec("node scripts/write.js"); return yield* w.readFile("out.json") })
const untraced = CI.step("untraced", function* () { const w = yield* CI.workspace; yield* CI.env("PIN"); yield* w.exec("node scripts/write.js untraced.json", { trace: false }) })
const copyUntraced = CI.step("copy untraced", function* () { yield* copy; yield* untraced; const w = yield* CI.workspace; yield* w.exec("node scripts/copy.js untraced.json untraced-copy.json") })
const copy = CI.step("copy", function* () { yield* write; const w = yield* CI.workspace; yield* w.exec("node scripts/copy.js") })
const secrets = CI.step("secrets", function* () { const w = yield* CI.workspace; yield* w.exec("npm run secrets") })
// Vite+ runs these: one reads what the step with the secret wrote, one what a build wrote.
const kept = CI.step("kept", function* () { yield* write; const w = yield* CI.workspace; yield* w.exec("npm run kept") })
const build = CI.step("build", function* () { const w = yield* CI.workspace; yield* w.exec("npm run build") })
const built = CI.step("built", function* () { yield* build; const w = yield* CI.workspace; yield* w.exec("npm run built") })
const generated = CI.step("generated", function* () { const w = yield* CI.workspace; yield* w.exec("npm run generated") })
export default CI.workflow("pin", function* () { yield* lint; yield* inherited; yield* file; yield* traced; yield* bound; yield* copy; yield* copyUntraced; yield* secrets; yield* kept; yield* built; yield* generated })
`);
  writeFileSync(join(root, ".gitignore"), "node_modules\n.effect-ci\n.env.local\n*.json\n!package.json\ndist\n");
  writeFileSync(join(root, ".env.local"), envFile);
  writeFileSync(join(root, "secrets.json"), secrets);
  // What an install script generated, as the host describes its install.
  writeFileSync(join(root, "client.json"), "{}");
  const install = join(base, "install.json");
  writeFileSync(install, JSON.stringify({ scripts: [{ cwd: root, reads: [], readDirs: [], writes: [join(root, "client.json")] }], links: {} }));
  execFileSync("pnpm", ["install"], { cwd: root, stdio: "ignore" });
  git("init", "-q", "-b", "main");
  git("add", "-A");
  git("commit", "-qm", "init");
  execFileSync("git", ["init", "-q", "--bare", remote]);

  // Vite+'s remote cache: keeps everything it is sent.
  const sent: Array<Buffer> = [];
  const server = createServer((request, response) => {
    sent.push(Buffer.from(request.url ?? ""));
    request.on("data", (chunk: Buffer) => { sent.push(chunk); }).on("end", () => { response.statusCode = 404; response.end(); });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());

  // A global vp that doesn't start, as in the host's image under this HOME: the project's own must do.
  const broken = join(base, "bin");
  mkdirSync(broken);
  writeFileSync(join(broken, "vp"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });

  const keys = generateKeyPairSync("ed25519");
  const evidence = join(base, "evidence.jsonl");
  const run = (env: Readonly<Record<string, string>>) => new Promise<string>((resolve, reject) => {
    const child = spawn(process.execPath, [bin, "run", "--format=text"], { cwd: root, env: { ...process.env, AI_AGENT: "", HOME: home, PATH: `${broken}:${process.env.PATH}`,
      VP_REMOTE_CACHE_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, VP_REMOTE_CACHE: "read-write", ...env } });
    let output = "";
    child.stdout.on("data", chunk => { output += chunk; });
    child.stderr.on("data", chunk => { output += chunk; });
    child.on("close", status => status === 0 ? resolve(output) : reject(new Error(output)));
  });
  const hosted = { EFFECT_CI_HOST_WORKSPACE: "1", EFFECT_CI_INSTALL_TRACE: install, EFFECT_CI_HOST_EVIDENCE: evidence, EFFECT_CI_ENV: "PIN", PIN: pin, VITE_PIN: pin };
  // A GitHub Actions runner that signs evidence into Git notes.
  const runner = { GITHUB_ACTIONS: "true", ACTIONS_ID_TOKEN_REQUEST_URL: "x", ACTIONS_ID_TOKEN_REQUEST_TOKEN: "x", EFFECT_CI_ENV: "PIN", PIN: pin, VITE_PIN: pin,
    EFFECT_CI_CHECK_PUBLIC_KEY: keys.publicKey.export({ type: "spki", format: "pem" }) as string,
    EFFECT_CI_CHECK_PRIVATE_KEY: keys.privateKey.export({ type: "pkcs8", format: "pem" }) as string };

  const host = { EFFECT_CI_RECEIPT_KEY: JSON.stringify(generateKeyPairSync("ed25519").privateKey.export({ format: "jwk" })), EFFECT_CI_ARTIFACTS_NAMESPACE: "effect-ci" };
  const receipts: Array<CheckReceipt> = [];
  const exports = { Host: { getByName: () => ({ forRepository: async () => receipts,
    add: async (_repo: string, _key: string, receipt: CheckReceipt) => { receipts.push(receipt); } }) } };

  const output = await run(hosted);
  assert.match(output, /read 8/, "the bound command got the PIN");
  const report = readFileSync(evidence, "utf8");
  await issueHostReceipts(host, exports, { repository }, "run", report, main, "image");
  assert.ok(receipts.some(receipt => receipt.claim.subject.stepId === "lint"), "a step that reads no variable still gets its receipt");
  for (const [step, what] of Object.entries({ built: "a build wrote", generated: "an install script generated" }))
    assert.ok(receipts.some(receipt => receipt.claim.subject.stepId === step), `and so does one that reads what ${what}`);

  const actions = await run({ ...runner, GITHUB_REPOSITORY: "acme/pin" });
  git("push", "-q", remote, "refs/notes/*:refs/notes/*");
  const notes = execFileSync("git", ["cat-file", "--batch-all-objects", "--batch"], { cwd: remote, maxBuffer: 64 * 1024 * 1024 });
  assert.match(notes.toString(), /src\/app\.txt/, "evidence was pushed");
  assert.ok(sent.length > 0, "the remote cache was used");

  assert.deepEqual(found({ output: Buffer.from(output), actions: Buffer.from(actions), report: Buffer.from(report),
    receipts: Buffer.from(JSON.stringify(receipts)), notes, "remote cache": Buffer.concat(sent), ...files(join(root, ".effect-ci")) }), []);

  // A step's record is named by a hash that covers VITE_PIN. Only this machine's own key makes it: another's differs.
  const steps = () => new Set(readdirSync(join(root, ".effect-ci/cache/node_modules/steps")));
  const here = steps();
  rmSync(join(root, ".effect-ci"), { recursive: true });
  const elsewhere = join(base, "elsewhere");
  mkdirSync(elsewhere);
  await run({ ...hosted, HOME: elsewhere });
  const there = steps();
  assert.ok(there.size > 0);
  assert.deepEqual([...there].filter(name => here.has(name)), []);

  // An older CLI's report, and a receipt from an older host, hold a hash: neither is stored or handed on.
  for (const file of ["copy.json", "untraced-copy.json"]) assert.equal(readFileSync(join(root, file), "utf8"), pin, "both steps ran");
  const [line] = report.trim().split("\n").map(text => JSON.parse(text));
  const old = { ...line.evidence, env: { PIN: createHash("sha256").update(pin).digest("hex") } };
  assert.equal(await issueHostReceipts(host, exports, { repository }, "old", JSON.stringify({ ...line, evidence: old }), main, "image"), 0);
  const trusted = () => trustedEvidence(host, exports, { repository }, { own: main, reads: [main] }, "image");
  const before = await trusted();
  assert.ok(before.length > 0);
  receipts.push(await signReceipt(host, { ...receipts[0]!.claim.subject }, old, "host-run:old"));
  assert.deepEqual(await trusted(), before);
});

test("a variable ci.ts does not declare never reaches a host's check, so setting it changes nothing", { timeout: 300_000 }, async t => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "effect-ci-unset-variable-")));
  const root = join(base, "project"), report = join(base, "report.jsonl"), trusted = join(base, "trusted.json");
  t.after(() => rmSync(base, { recursive: true, force: true }));
  mkdirSync(join(root, ".agents"), { recursive: true });
  const write = (path: string, text: string) => writeFileSync(join(root, path), text);
  write("package.json", JSON.stringify({ name: "unset", private: true, type: "module", packageManager: "pnpm@12.8.1",
    scripts: { "check-named": "vp run named", "check-pattern": "vp run pattern" }, devDependencies: { "vite-plus": `link:${vitePlus}` } }));
  write("vite.config.ts", `export default { run: { cache: { scripts: true, tasks: true }, tasks: {
  named: { command: "node read.js", cache: { env: ["APP_MODE"] } }, pattern: { command: "node read.js", cache: { env: ["APP_*"] } } } } }\n`);
  write("read.js", `import { readFileSync } from "node:fs"\nreadFileSync("package.json")\nif (process.env.APP_MODE === "broken") { console.error("APP_MODE is broken"); process.exit(1) }\n`);
  write(".agents/ci.ts", `import * as CI from ${JSON.stringify(ci)}
const step = (name) => CI.step(name, function* () { const w = yield* CI.workspace; yield* w.exec("npm run check-" + name) })
export const named = step("named")
export const pattern = step("pattern")
export default CI.workflow("unset", function* () { yield* named; yield* pattern })
`);
  write(".gitignore", "node_modules\n.effect-ci\n");
  execFileSync("pnpm", ["install"], { cwd: root, stdio: "ignore" });
  const git = (...args: ReadonlyArray<string>) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@localhost", ...args], { cwd: root, stdio: "ignore" });
  git("init", "-q", "-b", "main");
  git("add", "-A");
  git("commit", "-qm", "init");
  const run = (env: Readonly<Record<string, string>>, only: ReadonlyArray<string> = []) => {
    // A fresh Container: nothing cached in it.
    rmSync(join(root, ".effect-ci"), { recursive: true, force: true });
    rmSync(join(root, "node_modules/.vite"), { recursive: true, force: true });
    return spawnSync(process.execPath, [bin, "run", ...only, "--format=text"], { cwd: root, encoding: "utf8",
      env: { ...process.env, AI_AGENT: "", EFFECT_CI_HOST_WORKSPACE: "1", ...env } });
  };
  const first = run({ EFFECT_CI_HOST_EVIDENCE: report });
  assert.equal(first.status, 0, first.stdout + first.stderr);
  const lines = readFileSync(report, "utf8").trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(lines.map(line => line.subject.stepId).sort(), ["named", "pattern"]);
  const trust = () => { writeFileSync(trusted, JSON.stringify(lines.map(line => ({ ...line, agent: "host-run:main", issuedAt: "now" })))); return { EFFECT_CI_TRUSTED_EVIDENCE: trusted }; };
  const same = run(trust());
  assert.equal((same.stdout + same.stderr).match(/verified by the receipt/g)?.length, 2, same.stdout + same.stderr);
  for (const name of ["named", "pattern"]) {
    const set = run({ ...trust(), APP_MODE: "broken" }, [name]);
    assert.equal(set.status, 0, set.stdout + set.stderr);
    assert.match(set.stdout + set.stderr, /verified by the receipt/);
    // Run for real, too: the check itself doesn't see it.
    assert.equal(run({ APP_MODE: "broken" }, [name]).status, 0);
  }
});
