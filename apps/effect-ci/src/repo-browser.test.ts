import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

// The built page (repo-browser/dist/page.txt) is not part of this test.
registerHooks({ load: (url, context, next) => url.endsWith("/page.txt") ? { format: "module", source: 'export default "{}"', shortCircuit: true } : next(url, context),
  resolve: (specifier, context, next) => specifier.endsWith("/page.txt") ? { url: new URL(specifier, context.parentURL).href, shortCircuit: true } : next(specifier, context) });
const { repoBrowser } = await import("./repo-browser.ts");

test("/repos says when each repository last landed: Artifacts answers no push time for any", async () => {
  const repo = (name: string) => ({ id: name, name, description: null, defaultBranch: "main", createdAt: "2026-12-22T19:10:41.733Z", updatedAt: "2026-12-22T19:10:42.283Z",
    lastPushAt: null, source: null, readOnly: false, remote: `https://artifacts.invalid/git/ns/${name}.git`, status: "ready" });
  const binding = { list: async () => ({ repos: [repo("landed"), repo("quiet")], total: 2 }) } as unknown as Artifacts;
  const asked: unknown[] = [], at = Date.parse("2026-12-22T19:14:28.000Z");
  const list = (lastLandings: Parameters<typeof repoBrowser>[3]) => repoBrowser(new Request("https://host.invalid/api/artifacts/namespaces/ns/repos"), binding, "ns", lastLandings)
    .then(async response => ((await response.json()) as { result: { name: string; last_push_at: string | null }[] }).result.map(({ name, last_push_at }) => [name, last_push_at]));
  assert.deepEqual(await list(async repos => { asked.push(repos); return { landed: at }; }), [["landed", "2026-12-22T19:14:28.000Z"], ["quiet", null]]);
  assert.deepEqual(asked, [[{ name: "landed", branch: "main" }, { name: "quiet", branch: "main" }]], "all in one call");
  assert.deepEqual(await list(async () => { throw new Error("no Host"); }), [["landed", null], ["quiet", null]], "the list never fails for it");
});
