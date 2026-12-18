/** Keeps a Container snapshot only while it's reused. The host Worker's cron runs `sweepSnapshots`:
 * it deletes what the ledger says is due (not restored in 24 hours, or replaced) and every
 * snapshot whose Container application no longer exists. `ci setup` sweeps orphans once too. */
const api = "https://api.cloudflare.com/client/v4";

export interface SnapshotApi {
  readonly accountId: string;
  readonly token: string;
  readonly fetch?: typeof fetch;
}

const call = async ({ accountId, token, fetch: fetcher = fetch }: SnapshotApi, path: string, method = "GET") => {
  const response = await fetcher(`${api}/accounts/${accountId}/containers${path}`, { method, headers: { authorization: `Bearer ${token}` } });
  const body = await response.json().catch(() => ({})) as { result?: unknown; result_info?: { next_page_token?: string } };
  return { status: response.status, ok: response.ok, body };
};

/** Deletes each snapshot. Returns the ids that are gone (deleted now or already, 404);
 * 409 (in use, or still a parent) waits for the next sweep. */
export const deleteSnapshots = async (target: SnapshotApi, ids: ReadonlyArray<string>): Promise<ReadonlyArray<string>> => {
  const gone: Array<string> = [];
  for (let i = 0; i < ids.length; i += 8) {
    const batch = ids.slice(i, i + 8).filter(id => /^[0-9a-f-]{36}$/.test(id));
    const statuses = await Promise.all(batch.map(id => call(target, `/snapshots/${id}`, "DELETE").then(result => result.status, () => 0)));
    batch.forEach((id, index) => { if (statuses[index]! < 300 || statuses[index] === 404) gone.push(id); });
  }
  return gone;
};

interface Snapshot { readonly id: string; readonly application_id: string; readonly parent_snapshot_id?: string | null; readonly created_at: string }

/** Every snapshot on the account, and the Container applications that exist. */
export const listSnapshots = async (target: SnapshotApi) => {
  const applications = await call(target, "/applications");
  if (!applications.ok || !Array.isArray(applications.body.result)) throw Error(`Container applications list failed (${applications.status})`);
  const snapshots: Array<Snapshot> = [];
  for (let token = ""; ;) {
    const page = await call(target, `/snapshots?per_page=1000${token ? `&page_token=${encodeURIComponent(token)}` : ""}`);
    if (!page.ok || !Array.isArray(page.body.result)) throw Error(`Container snapshots list failed (${page.status})`);
    snapshots.push(...page.body.result as ReadonlyArray<Snapshot>);
    token = page.body.result_info?.next_page_token ?? "";
    if (!token) return { applications: applications.body.result as ReadonlyArray<{ id: string; name: string }>, snapshots };
  }
};

/** Deletes snapshots children first: a parent is deleted only once it has no children left. */
export const deleteTree = async (target: SnapshotApi, snapshots: ReadonlyArray<Snapshot>): Promise<number> => {
  let remaining = snapshots.map(snapshot => ({ id: snapshot.id, ...(snapshot.parent_snapshot_id ? { parent: snapshot.parent_snapshot_id } : {}) }));
  let deleted = 0;
  while (remaining.length) {
    const parents = new Set(remaining.flatMap(snapshot => snapshot.parent ? [snapshot.parent] : []));
    const leaves = remaining.filter(snapshot => !parents.has(snapshot.id));
    if (!leaves.length) break;
    const gone = new Set(await deleteSnapshots(target, leaves.map(snapshot => snapshot.id)));
    if (!gone.size) break;
    deleted += gone.size;
    remaining = remaining.filter(snapshot => !gone.has(snapshot.id));
  }
  return deleted;
};
