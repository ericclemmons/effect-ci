/** Keeps a Container snapshot only while it's reused. The snapshot ledger (the WorkspaceContainer
 * `snapshots:v1`) wakes for its next due snapshot (not restored in 24 hours, or replaced) and
 * deletes only those, by id: no cron, and no listing of the account's snapshots. */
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
