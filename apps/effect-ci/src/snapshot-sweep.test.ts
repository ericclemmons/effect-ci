import assert from "node:assert/strict";
import test from "node:test";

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
