// What an update does with the images its project no longer needs.
import assert from "node:assert/strict";
import test from "node:test";
import { type Host, land, repositories, setup, without } from "./host-deploys.fixture.ts";

test("an update removes what neither it nor the version before it needs, unless a run in progress may use it", async t => {
  const repository = repositories(t);
  const a = repository("a", { one: "FROM a1\n", two: "FROM a2\n" }), first = await setup(a, "a");
  // The live version starts both, and a host can be rolled back to it.
  const edited = repository("a", { one: "FROM a1\n" }), next = await setup(edited, "a", first.live);
  const names = ({ images }: Host) => Object.keys(images).sort();
  assert.deepEqual(names(next), names(first));
  assert.match(next.stderr, /kept to roll back to the version before this one: image-[0-9a-f]{12}\. The next update removes them\./);
  const removed = await setup(edited, "a", next.live);
  const [gone] = Object.keys(first.images).filter(id => !(id in removed.images)) as [string];
  assert.equal(next.images[gone], first.images[gone], "the same one, not built again");
  const left = Object.keys(removed.images);
  assert.deepEqual(left, Object.keys(without(first.images, gone)));

  // Asked for again, it is there, and stays like any other.
  const again = await setup(repository("a", { one: "FROM a1\n", two: "FROM a2\n" }), "a", next.live);
  assert.deepEqual(names(again), names(first));
  assert.deepEqual(names(await setup(repository("a", { one: "FROM a1\n" }), "a", again.live)), names(first));

  const busy = await setup(edited, "a", next.live, { SETUP_RUNS: "1" });
  assert.deepEqual([Object.keys(busy.images).sort(), busy.images[gone]], [Object.keys(first.images).sort(), first.images[gone]]);
  assert.match(busy.stderr, new RegExp(`a run in progress may use them: ${gone}\\.`));
  assert.deepEqual(Object.keys((await setup(edited, "a", busy.live)).images), left, "the next update removes it");
  // A host's own deploy runs in one.
  assert.equal((await land(edited, "a", next.live, { EFFECT_CI_IMAGE: gone })).images[gone], first.images[gone]);
});

test("an image whose content is recorded in an older form starts for no run, so an update removes it, whoever had it", async t => {
  const repository = repositories(t);
  const a = repository("a", { one: "FROM a1\n" }), first = await setup(a, "a"), [id] = Object.keys(first.images) as [string];
  for (const text of [id, `${id}=${"a".repeat(64)}`, `${id}=${"a".repeat(64)}=b`]) {
    const older = structuredClone(first.live) as any;
    older.worker.bindings.find((binding: { name: string }) => binding.name === "EFFECT_CI_IMAGES").text = text;
    const next = await setup(repository("empty", {}), "c", older);
    assert.deepEqual([next.images, (await setup(repository("empty", {}), "c", next.live)).images], [first.images, {}], text);
    if (text !== id) continue;
    const again = await setup(a, "a", (await setup(a, "a", older)).live);
    assert.deepEqual([again.built.length, again.built.includes(id)], [1, false], "built again, under another name");
    assert.deepEqual(Object.keys(again.images), again.built);
  }
});
