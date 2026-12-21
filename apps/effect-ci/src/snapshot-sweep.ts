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

interface Application { readonly id: string; readonly name: string; readonly durable_objects?: { readonly namespace_id?: string } }
interface Namespace { readonly id: string; readonly name: string }

/** The host's Container applications: those attached to its `<host>_WorkspaceContainer`
 * Durable Object namespace (exact name), whatever the application is called. */
export const hostApplications = (host: string, namespaces: ReadonlyArray<Namespace>, applications: ReadonlyArray<Application>) => {
  const namespace = namespaces.find(candidate => candidate.name === `${host}_WorkspaceContainer`);
  return namespace ? applications.filter(application => application.durable_objects?.namespace_id === namespace.id) : [];
};

/** Every Durable Object namespace on the account. */
const durableObjectNamespaces = async ({ accountId, token, fetch: fetcher = fetch }: SnapshotApi): Promise<ReadonlyArray<Namespace>> => {
  const namespaces: Array<Namespace> = [];
  for (let page = 1; ; page++) {
    const response = await fetcher(`${api}/accounts/${accountId}/workers/durable_objects/namespaces?per_page=1000&page=${page}`, { headers: { authorization: `Bearer ${token}` } });
    const body = await response.json().catch(() => ({})) as { result?: ReadonlyArray<Namespace>; result_info?: { total_pages?: number } };
    if (!response.ok || !Array.isArray(body.result)) throw Error(`Durable Object namespaces list failed (${response.status})`);
    namespaces.push(...body.result);
    if (page >= (body.result_info?.total_pages ?? 1)) return namespaces;
  }
};

interface Snapshot { readonly id: string; readonly application_id: string; readonly parent_snapshot_id?: string | null }

/** The host's Container snapshots, found before teardown deletes its applications (and with them the link).
 * Only teardown lists snapshots: the host itself deletes its own by id (the ledger). */
export const hostSnapshots = async (target: SnapshotApi, host: string) => {
  const applications = await call(target, "/applications");
  if (!applications.ok || !Array.isArray(applications.body.result)) throw Error(`Container applications list failed (${applications.status})`);
  const own = hostApplications(host, await durableObjectNamespaces(target), applications.body.result as ReadonlyArray<Application>);
  const ids = new Set(own.map(application => application.id));
  const snapshots: Array<Snapshot> = [];
  for (let token = ""; ids.size;) {
    const page = await call(target, `/snapshots?per_page=1000${token ? `&page_token=${encodeURIComponent(token)}` : ""}`);
    if (!page.ok || !Array.isArray(page.body.result)) throw Error(`Container snapshots list failed (${page.status})`);
    snapshots.push(...(page.body.result as ReadonlyArray<Snapshot>).filter(snapshot => ids.has(snapshot.application_id)));
    token = page.body.result_info?.next_page_token ?? "";
    if (!token) break;
  }
  return { applications: own.map(application => application.name), snapshots };
};

/** Deletes snapshots children first: a parent goes once it has no children left. Returns how many went. */
export const deleteSnapshotTree = async (target: SnapshotApi, snapshots: ReadonlyArray<Snapshot>): Promise<number> => {
  let remaining = snapshots.map(snapshot => ({ id: snapshot.id, parent: snapshot.parent_snapshot_id ?? undefined }));
  let deleted = 0;
  while (remaining.length) {
    const parents = new Set(remaining.flatMap(snapshot => snapshot.parent ? [snapshot.parent] : []));
    const leaves = remaining.filter(snapshot => !parents.has(snapshot.id));
    const gone = new Set(leaves.length ? await deleteSnapshots(target, leaves.map(snapshot => snapshot.id)) : []);
    if (!gone.size) break;
    deleted += gone.size;
    remaining = remaining.filter(snapshot => !gone.has(snapshot.id));
  }
  return deleted;
};
