// Several repositories on one host: each deploy sees one of them, and must leave the others' images alone.
// On the compiled stack, from a fake Cloudflare that answers as the live one does (kept-settings.fixture.ts).
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { boundImage } from "./image-source.ts";

interface Host { readonly images: Record<string, string>; readonly built: ReadonlyArray<string>; readonly settings: Record<string, any>; readonly live: any; readonly stderr: string }
const deploy = (project: string, live?: unknown, env: Record<string, string> = {}): Host => {
  const { PATH, HOME } = process.env;
  const run = spawnSync(process.execPath, [fileURLToPath(new URL("./kept-settings.fixture.ts", import.meta.url))],
    { cwd: fileURLToPath(new URL("../../..", import.meta.url)), env: { PATH, HOME, SETUP_VERSION: "99.0.0", SETUP_PROJECT: project, ...env }, input: live === undefined ? "" : JSON.stringify(live), encoding: "utf8", timeout: 180_000 });
  assert.equal(run.status, 0, run.stderr);
  return { ...JSON.parse(run.stdout.trim().split("\n").at(-1)!), stderr: run.stderr };
};
/** A run of `name`'s landed main that deploys the host, as the host starts it (standalone-worker.ts). */
const land = (project: string, name: string, live: unknown, env: Record<string, string> = {}) => deploy(project, live, { CI: "true", EFFECT_CI_SELF_DEPLOY: "1", EFFECT_CI_STATE_STORE: "cloudflare",
  EFFECT_CI_TOKEN_ISSUER: "issuer", EFFECT_CI_OPERATOR_EMAILS: "login@example.invalid", EFFECT_CI_WORKER_NAME: "effect-ci", EFFECT_CI_HOST_REPOSITORY: name, ...env });

const repositories = (t: { after: (clean: () => void) => void }) => {
  const root = mkdtempSync(join(tmpdir(), "effect-ci-shared-host-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  /** Commits a repository whose workflow uses these Dockerfiles. */
  return (name: string, images: Record<string, string>) => {
    const directory = join(root, name);
    rmSync(directory, { recursive: true, force: true });
    mkdirSync(join(directory, ".agents"), { recursive: true });
    for (const [path, dockerfile] of Object.entries(images)) { mkdirSync(join(directory, ".agents", path)); writeFileSync(join(directory, ".agents", path, "Dockerfile"), dockerfile); }
    writeFileSync(join(directory, ".agents/ci.ts"), Object.keys(images).map(path => `CI.image(new URL("./${path}/Dockerfile", import.meta.url));\n`).join(""));
    const git = (...args: string[]) => execFileSync("git", ["-C", directory, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { stdio: "ignore" });
    git("init", "-q"); git("add", "-A"); git("commit", "-qm", "x");
    return directory;
  };
};
const without = (all: Record<string, string>, ...gone: string[]) => Object.fromEntries(Object.entries(all).filter(([id]) => !gone.includes(id)));

/** What is left after the update that keeps nothing for a rollback any more. */
const settled = (project: string, name: string, { live }: Host) => land(project, name, live);

/** `ci setup` in `project`, which is `name` on the host. */
const setup = (project: string, name: string, live?: unknown, env: Record<string, string> = {}) => deploy(project, live, { EFFECT_CI_HOST_REPOSITORY: name, ...env });

test("a deploy that doesn't say whose it is, and a landing in either repository, keep the other's images as they are", t => {
  const repository = repositories(t);
  const a = repository("a", { one: "FROM a1\n", two: "FROM a2\n" }), b = repository("b", { tools: "FROM b1\n" }), none = repository("none", {});

  const first = deploy(a);
  const [one, two] = first.built as [string, string];
  assert.equal(Object.keys(first.images).length, 2);
  // The bug: this deleted both.
  const other = deploy(none, first.live);
  assert.deepEqual(other.images, first.images);
  assert.deepEqual(other.built, [], "and builds nothing");
  assert.equal(other.settings.EFFECT_CI_IMAGES, first.settings.EFFECT_CI_IMAGES, "runs still find them by content");
  assert.match(other.stderr, new RegExp(`Kept on effect-ci, though this repository doesn't declare them: image-[0-9a-f]{12} \\(whose isn't recorded\\), `));

  const both = deploy(b, other.live);
  const [tools] = both.built as [string];
  assert.deepEqual(without(both.images, tools), first.images);
  assert.deepEqual(Object.keys(deploy(a, both.live).images).sort(), [one, two, tools].sort());

  // Landings record whose images they are.
  const landedA = land(a, "a", undefined);
  const landedB = land(b, "b", landedA.live);
  assert.deepEqual(without(landedB.images, tools), without(landedA.images, tools));
  assert.match(landedB.stderr, /image-[0-9a-f]{12} \(a\), image-[0-9a-f]{12} \(a\)\n/);
  assert.equal(Object.keys(landedB.images).length, 3);

  // Only a's deploys remove a's: not one that doesn't say whose it is, and not b's landing.
  const smaller = repository("a", { one: "FROM a1\n" });
  assert.equal(Object.keys(deploy(smaller, landedB.live).images).length, 3);
  assert.equal(Object.keys(land(b, "b", landedB.live).images).length, 3);
  const removed = settled(smaller, "a", land(smaller, "a", landedB.live));
  assert.equal(Object.keys(removed.images).length, 2);
  assert.equal(removed.images[tools], landedB.images[tools]);
  // A setup in between forgets no owner.
  assert.deepEqual(Object.keys(settled(none, "a", land(none, "a", deploy(none, removed.live).live)).images), [tools]);
});

test("an update removes what neither it nor the version before it needs, unless a run in progress may use it", t => {
  const repository = repositories(t);
  const a = repository("a", { one: "FROM a1\n", two: "FROM a2\n" }), first = setup(a, "a");
  // The live version starts both, and a host can be rolled back to it.
  const edited = repository("a", { one: "FROM a1\n" }), next = setup(edited, "a", first.live);
  const names = ({ images }: Host) => Object.keys(images).sort();
  assert.deepEqual(names(next), names(first));
  assert.match(next.stderr, /kept to roll back to the version before this one: image-[0-9a-f]{12}\. The next update removes them\./);
  const removed = setup(edited, "a", next.live);
  const [gone] = Object.keys(first.images).filter(id => !(id in removed.images)) as [string];
  assert.equal(next.images[gone], first.images[gone], "the same one, not built again");
  const left = Object.keys(removed.images);
  assert.deepEqual(left, Object.keys(without(first.images, gone)));

  // Rolled back, the host is the older version again, and keeps what that one needs.
  assert.deepEqual(names(setup(edited, "a", first.live)), names(first));
  // Asked for again, it is there, and stays like any other.
  const again = setup(repository("a", { one: "FROM a1\n", two: "FROM a2\n" }), "a", next.live);
  assert.deepEqual(names(again), names(first));
  assert.deepEqual(names(setup(repository("a", { one: "FROM a1\n" }), "a", again.live)), names(first));

  const busy = setup(edited, "a", next.live, { SETUP_RUNS: "1" });
  assert.deepEqual([Object.keys(busy.images).sort(), busy.images[gone]], [Object.keys(first.images).sort(), first.images[gone]]);
  assert.match(busy.stderr, new RegExp(`a run in progress may use them: ${gone}\\.`));
  assert.deepEqual(Object.keys(setup(edited, "a", busy.live).images), left, "the next update removes it");
  // A host's own deploy runs in one.
  assert.equal(land(edited, "a", next.live, { EFFECT_CI_IMAGE: gone }).images[gone], first.images[gone]);
});

test("an image whose content is recorded in an older form starts for no run, so an update removes it, whoever had it", t => {
  const repository = repositories(t);
  const a = repository("a", { one: "FROM a1\n" }), first = setup(a, "a"), [id] = Object.keys(first.images) as [string];
  for (const text of [id, `${id}=${"a".repeat(64)}`, `${id}=${"a".repeat(64)}=b`]) {
    const older = structuredClone(first.live) as any;
    older.worker.bindings.find((binding: { name: string }) => binding.name === "EFFECT_CI_IMAGES").text = text;
    const next = setup(repository("empty", {}), "c", older);
    assert.deepEqual([next.images, setup(repository("empty", {}), "c", next.live).images], [first.images, {}], text);
    const rebuilt = setup(a, "a", older), again = setup(a, "a", rebuilt.live);
    assert.deepEqual([again.built.length, again.built.includes(id)], [1, false], "built again, under another name");
    assert.deepEqual(Object.keys(again.images), again.built);
  }
});

test("a deploy never removes an image whose owner isn't recorded, or that another repository also has", t => {
  const repository = repositories(t);
  const a = repository("a", { one: "FROM a1\n" }), empty = repository("empty", {});
  // Nor one a deploy that doesn't say whose it is also declared, before or after: it may have been from another repository.
  const { live, images } = deploy(a);
  assert.deepEqual(land(empty, "a", live).images, images);
  assert.deepEqual(land(empty, "a", land(a, "a", live).live).images, images);
  assert.deepEqual(land(empty, "a", deploy(repository("c", { one: "FROM a1\n" }), land(a, "a", undefined).live).live).images, images);

  // The same Dockerfile at the same path in two repositories is one image.
  const shared = land(repository("b", { one: "FROM a1\n" }), "b", land(a, "a", undefined).live);
  assert.equal(Object.keys(shared.images).length, 1);
  const left = land(empty, "a", shared.live);
  assert.equal(Object.keys(left.images).length, 1);
  assert.deepEqual(settled(empty, "b", land(empty, "b", left.live)).images, {});
});

test("two images with one name, from different files, are both kept and each starts for its own content", t => {
  const repository = repositories(t);
  // The name counts the Dockerfile and what it copies; the content also counts where it is.
  const a = repository("a", { one: "FROM same\n" }), b = repository("b", { other: "FROM same\n" });
  const first = land(a, "a", undefined), second = land(b, "b", first.live);
  assert.deepEqual(second.images, { ...first.images, [second.built[0]!]: second.images[second.built[0]!] });
  assert.equal(Object.keys(second.images).length, 2);
  for (const entry of (second.settings.EFFECT_CI_IMAGES as string).split(",")) {
    const [id, content] = entry.split("=") as [string, string];
    assert.equal(boundImage(second.settings.EFFECT_CI_IMAGES, content), id);
    assert.match(id, /^image-[0-9a-f]{12}$/, "a name the host starts");
  }
  assert.deepEqual(land(b, "b", second.live).built, second.built, "and the same one next time");
});

test("a host whose images can't be read is left alone", t => {
  const { live } = deploy(repositories(t)("a", { one: "FROM a1\n" }));
  assert.throws(() => deploy(repositories(t)("none", {}), { ...live, containers: undefined }), /Could not read effect-ci's images, so nothing was changed/);
});
