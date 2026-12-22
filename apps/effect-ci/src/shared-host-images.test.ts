// Several repositories on one host: each deploy sees one of them, and must leave the others' images alone.
import assert from "node:assert/strict";
import test from "node:test";
import { deploy, land, repositories, settled, without } from "./host-deploys.fixture.ts";
import { boundImage } from "./image-source.ts";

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
