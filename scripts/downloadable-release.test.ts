import assert from "node:assert/strict";
import test from "node:test";
import { downloadableRelease } from "./downloadable-release.ts";

/** npm, with these releases, oldest first, and what each address of a download answers. */
const npm = (answers: Readonly<Record<string, { readonly fresh: number; readonly plain: number }>>) => {
  const asked: string[] = [], versions = Object.keys(answers);
  const ask = (async (url: string) => {
    const version = /effect-ci-(.+)\.tgz/.exec(url)?.[1];
    if (!version) return Response.json({ versions: Object.fromEntries(versions.map(name => [name, {}])), time: Object.fromEntries(versions.map((name, n) => [name, `2026-12-23T02:0${n}:00Z`])) });
    asked.push(url.replace(/.*\/-\/effect-ci-|\.tgz|=\d+/g, ""));
    return new Response(null, { status: answers[version]![url.includes("?") ? "fresh" : "plain"] });
  }) as typeof fetch;
  return { ask, asked };
};
const works = { fresh: 200, plain: 200 };

test("a release npm lists before its download works is left out, and its plain address is never asked", async () => {
  const { ask, asked } = npm({ "0.1.9": works, "0.1.10": works, "0.1.11": { fresh: 404, plain: 404 } });
  assert.equal(await downloadableRelease(ask), "0.1.10");
  assert.deepEqual(asked, ["0.1.11?t", "0.1.10?t", "0.1.10"]);
});

test("so is one whose 404 npm's CDN still keeps, and the newest is named as soon as it installs", async () => {
  assert.equal(await downloadableRelease(npm({ "0.1.10": works, "0.1.11": { fresh: 200, plain: 404 } }).ask), "0.1.10");
  assert.equal(await downloadableRelease(npm({ "0.1.10": works, "0.1.11": works }).ask), "0.1.11");
});

test("without an answer from npm none is named", async () => {
  assert.equal(await downloadableRelease((async () => { throw Error("offline"); }) as unknown as typeof fetch), undefined);
  assert.equal(await downloadableRelease((async () => new Response("busy", { status: 503 })) as unknown as typeof fetch), undefined);
});
