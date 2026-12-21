import assert from "node:assert/strict";
import test from "node:test";

test("teardown finds a host's Container applications by its exact WorkspaceContainer namespace", async () => {
  const { hostApplications } = await import("./snapshot-sweep.ts");
  const namespaces = [{ id: "n1", name: "effect-ci_WorkspaceContainer" }, { id: "n2", name: "effect-ci-checks_WorkspaceContainer" }, { id: "n3", name: "effect-ci_CheckReceipts" }];
  const applications = [
    { id: "a1", name: "effect-ci-workspace", durable_objects: { namespace_id: "n1" } },
    { id: "a2", name: "effectci-workspacecontainer-containers-eqs6", durable_objects: { namespace_id: "n2" } },
    { id: "a3", name: "unrelated" },
  ];
  assert.deepEqual(hostApplications("effect-ci", namespaces, applications).map(a => a.id), ["a1"]);
  assert.deepEqual(hostApplications("effect-ci-checks", namespaces, applications).map(a => a.id), ["a2"]);
  assert.deepEqual(hostApplications("effect-ci-check", namespaces, applications), []);
  assert.deepEqual(hostApplications("gone", namespaces, applications), []);
});

test("teardown deletes a host's snapshots children first", async () => {
  const { deleteSnapshotTree } = await import("./snapshot-sweep.ts");
  const id = (n: number) => `00000000-0000-0000-0000-00000000000${n}`;
  const deletes: string[] = [];
  const fetcher = (async (url: string) => { deletes.push(url.slice(-36)); return new Response("{}", { status: 200 }); }) as typeof fetch;
  const deleted = await deleteSnapshotTree({ accountId: "a", token: "t", fetch: fetcher }, [
    { id: id(1), application_id: "x" }, { id: id(2), application_id: "x", parent_snapshot_id: id(1) }, { id: id(3), application_id: "x", parent_snapshot_id: id(2) }]);
  assert.equal(deleted, 3);
  assert.deepEqual(deletes, [id(3), id(2), id(1)]);
});
