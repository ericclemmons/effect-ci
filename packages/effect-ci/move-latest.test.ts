import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

/** Runs move-latest.sh for 0.1.10 with a stand-in for npm: how often a download answers 404 first, npm's latest, and whether it moves. */
const release = (t: TestContext, { fresh = 0, plain = 0, latest = "0.1.9", refuses = false, keeps = false }: { readonly fresh?: number; readonly plain?: number; readonly latest?: string; readonly refuses?: boolean; readonly keeps?: boolean }) => {
  const root = mkdtempSync(join(tmpdir(), "effect-ci-latest-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const stub = (name: string, script: string) => writeFileSync(join(root, name), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  writeFileSync(join(root, "latest"), latest);
  writeFileSync(join(root, "log"), "");
  stub("sleep", "exit 0");
  stub("jq", `node -p 'JSON.parse(fs.readFileSync(0, "utf8")).latest'`);
  stub("curl", `for url; do :; done
case "$url" in
*dist-tags*) echo "{\\"latest\\":\\"$(cat ${root}/latest)\\"}"; exit 0;;
*\\?t=*) what=fresh; fails=${fresh};;
*) what=plain; fails=${plain};;
esac
echo $what >> ${root}/log
[ "$(grep -c $what ${root}/log)" -gt $fails ] && printf 200 || printf 404`);
  stub("npm", `echo "npm $*" >> ${root}/log; ${refuses ? "echo 'npm error code E403' >&2; exit 1" : keeps ? "exit 0" : `echo 0.1.10 > ${root}/latest`}`);
  const { status, stdout } = spawnSync("sh", [new URL("move-latest.sh", import.meta.url).pathname, "0.1.10"], { encoding: "utf8", env: { PATH: `${root}:${process.env.PATH}` } });
  return { status, stdout, latest: readFileSync(join(root, "latest"), "utf8").trim(), asked: readFileSync(join(root, "log"), "utf8").trim().split("\n") };
};
const move = "npm dist-tag add effect-ci@0.1.10 latest";

test("latest moves once the release's download works, also past a 404 npm's CDN kept", t => {
  const { status, latest, asked } = release(t, { fresh: 2, plain: 1 });
  assert.deepEqual([status, latest], [0, "0.1.10"]);
  assert.deepEqual(asked, ["fresh", "fresh", "fresh", "plain", "fresh", "plain", move]);
});

test("a newer latest never goes back", t => {
  const { status, latest, asked, stdout } = release(t, { latest: "0.1.11" });
  assert.deepEqual([status, latest], [0, "0.1.11"]);
  assert.ok(!asked.includes(move));
  assert.match(stdout, /latest is 0\.1\.11 already, newer than 0\.1\.10: it stays/);
});

test("a release that stays on next fails, and says what to do", t => {
  for (const [what, options, says] of [
    ["no download", { fresh: 1000 }, /download doesn't work 20 minutes after/],
    ["no permission", { refuses: true }, /refused to move latest from 0\.1\.9.*Allow npm dist-tag/],
    ["moved nothing", { keeps: true }, /accepted the move, but 5 minutes later its latest is 0\.1\.9/],
  ] as const) {
    const { status, latest, stdout } = release(t, options);
    assert.deepEqual([status, latest], [1, "0.1.9"], what);
    assert.match(stdout, /^::error title=effect-ci 0\.1\.10 is not npm's latest::/m, what);
    assert.match(stdout, says, what);
    assert.match(stdout, /an owner of the package runs: npm dist-tag add effect-ci@0\.1\.10 latest/, what);
  }
});
