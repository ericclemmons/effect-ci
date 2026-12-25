// What an update builds, says about the images it keeps or removes, and how runs find them. Which ones those are is in ../domain/ownership.
import assert from "node:assert/strict";
import test from "node:test";
import { account, type Input } from "../models/ownership/account.ts";
import { boundImage } from "./image-source.ts";

const host = "/client/v4/accounts/00000000000000000000000000000000/workers/scripts/shop";
/** A host, and `ci setup` in one of its projects, with these Dockerfiles. */
const updated = () => {
  const world = account(), listed = () => (world.kept()[`${host}/settings`].bindings as Array<{ name: string; text: string }>).find(({ name }) => name === "EFFECT_CI_IMAGES")!;
  const update = async (project: string, files: Record<string, string>, more?: Partial<Input>) => {
    const asks = Object.keys(files).flatMap(path => /^(\w+)\/Dockerfile$/.exec(path)?.[1] ?? []).map(name => `CI.image(new URL("./${name}/Dockerfile", import.meta.url));`).join("\n");
    const { error, said, has, contexts } = await world.run({ op: "setup", env: { EFFECT_CI_HOST_REPOSITORY: project }, files: { ".agents/ci.ts": asks, ...Object.fromEntries(Object.entries(files).map(([path, text]) => [`.agents/${path}`, text])) }, ...more });
    return { error, said: said.join("\n"), built: contexts.sort(), images: has.flatMap(thing => /^image effectci-(image-[0-9a-f]{12})-/.exec(thing)?.[1] ?? []).sort() };
  };
  return { ...world, update, listed };
};

test("an update builds an image only when what its build gets changed, and says what it keeps and why", async () => {
  const { update } = updated(), tools = { "tools/Dockerfile": "FROM node:24\nCOPY lock /x\n", "tools/lock": "1", "tools/helper.ts": "1",
    // Another workflow's, in the same repository.
    "../examples/one/.agents/ci.ts": 'CI.image(new URL("./tools/Dockerfile", import.meta.url));', "../examples/one/.agents/tools/Dockerfile": "FROM example\n" }, both = { ...tools, "db/Dockerfile": "FROM db\n" };
  const first = await update("app", both), second = await update("app", { ...both, "tools/helper.ts": "2", "ci.ts.md": "edited" });
  assert.deepEqual([first.images.length, first.built], [2, ["./Dockerfile", "./Dockerfile ./lock"]]);
  assert.deepEqual([second.images, second.built], [first.images, []]);
  const next = await update("app", { ...tools, "tools/lock": "2" });
  assert.deepEqual([next.images.length, next.built.length], [3, 1]);
  assert.match(next.said, /kept to roll back to the version before this one: image-\w+, image-\w+\. The next update removes them\.$/m);
  assert.match((await update("app", { ...tools, "tools/lock": "2" }, { running: 1 })).said, /a run in progress may use them: image-\w+, image-\w+\. A later update removes them\.$/m);
  assert.match((await update("blog", {})).said, /^Kept on shop, though this repository doesn't declare them: image-\w+ \(app\)/m);
});

test("two images with one name, from different files, are both kept and each starts for its own content", async () => {
  // The name counts the Dockerfile and what it copies; the content also counts where it is.
  const { update, listed } = updated(), other = { "other/Dockerfile": "FROM same\n" };
  await update("app", { "one/Dockerfile": "FROM same\n" });
  const { images } = await update("blog", other), list = listed().text.split(",").map(entry => entry.split("=") as [string, string]);
  assert.deepEqual([images.length, list.map(([id]) => id).sort()], [2, images], "names that the host starts");
  for (const [id, content] of list) assert.equal(boundImage(listed().text, content), id);
  const again = await update("blog", other);
  assert.deepEqual([again.images, again.built], [images, []]);
});

test("a host whose images can't be read is left alone", async () => {
  const { update, kept } = updated();
  await update("app", { "one/Dockerfile": "FROM a1\n" });
  for (const path of Object.keys(kept())) if (path.startsWith(`${host}/versions/`)) delete kept()[path].resources;
  assert.match((await update("blog", {})).error!, /Could not read shop's images, so nothing was changed/);
});

test("an image whose content is recorded in an older form starts for no run, so an update removes it, whoever had it", async () => {
  const one = { "one/Dockerfile": "FROM a1\n" };
  for (const form of ["", `=${"a".repeat(64)}`, `=${"a".repeat(64)}=b`]) for (const uses of [{}, one]) {
    const { update, listed } = updated(), { images: [id] } = await update("app", one);
    listed().text = `${id}${form}`;
    const next = await update("other", uses), last = await update("other", uses);
    assert.deepEqual([next.images.includes(id!), last.images.includes(id!), last.images.length], [true, false, Object.keys(uses).length], "built again, under another name");
  }
});
