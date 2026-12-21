import assert from "node:assert/strict";
import test from "node:test";
import { installedWorkspaceKey } from "./installed-workspace.ts";

test("two repositories with the same manifest and lockfile never share an installed-workspace snapshot", async () => {
  const source = { readCommit: async () => ({ treeHash: "tree" }),
    readTree: async () => [{ name: "package.json", type: "blob", hash: "1" }, { name: "package-lock.json", type: "blob", hash: "2" }] };
  const keys = await Promise.all(["app", "my.app", "my-app"].map(repo => installedWorkspaceKey(source, repo, "a".repeat(40))));
  assert.equal(new Set(keys).size, 3);
  assert.equal(await installedWorkspaceKey(source, "app", "b".repeat(40)), keys[0], "the same repository and install: the same snapshot");
});
