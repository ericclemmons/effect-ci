// The host's repository browser: the Kumo Artifacts block (repo-browser/) at
// /repos, reading this host's Artifacts namespace through a read-only proxy at
// /api/artifacts. The caller checks Access first; nothing here writes.
import { handleArtifacts, type ArtifactsWorkerBinding } from "@cloudflare/artifacts/server";
import built from "../repo-browser/dist/page.txt";

const escape = (text: string) => text.replace(/[&<>"']/g, (character) => `&#${character.charCodeAt(0)};`);

let page: { readonly html: string; readonly run: string; readonly files: Readonly<Record<string, string>> } | undefined;

/** One tag per build: Vite can keep a file's name when only its preload helper changed, so names alone can't be cached forever. */
const buildTag = (() => {
  let tag: string | undefined;
  return () => {
    if (tag) return tag;
    let hash = 0x811c9dc5;
    for (let index = 0; index < built.length; index++) hash = Math.imul(hash ^ built.charCodeAt(index), 0x01000193);
    return tag = `"${(hash >>> 0).toString(36)}-${built.length.toString(36)}"`;
  };
})();

export const isRepoBrowserRoute = (path: string) =>
  path === "/repos" || path.startsWith("/repos/") || path.startsWith("/api/artifacts/");

/** When each repository's default branch last landed a commit (`Host.lastLandings`). */
type LastLandings = (repos: ReadonlyArray<{ readonly name: string; readonly branch: string }>) => Promise<Readonly<Record<string, number>>>;
interface ListedRepo { readonly name: string; readonly default_branch?: string | null; readonly last_push_at?: string | null }

/** Artifacts answers `last_push_at: null` for every repository: the host knows when it last landed a commit. */
export const withLastLandings = async (response: Response, lastLandings: LastLandings): Promise<Response> => {
  if (!response.ok) return response;
  const body = await response.clone().json() as { readonly result?: unknown };
  if (!Array.isArray(body.result)) return response;
  const repos = body.result as ReadonlyArray<ListedRepo>;
  const at = await lastLandings(repos.map(repo => ({ name: repo.name, branch: repo.default_branch || "main" }))).catch((): Readonly<Record<string, number>> => ({}));
  const headers = new Headers(response.headers);
  for (const name of ["content-length", "etag"]) headers.delete(name);
  return new Response(JSON.stringify({ ...body, result: repos.map(repo => {
    const landed = Object.hasOwn(at, repo.name) ? at[repo.name] : undefined;
    return repo.last_push_at || landed === undefined ? repo : { ...repo, last_push_at: new Date(landed).toISOString() };
  }) }), { status: response.status, headers });
};

export const repoBrowser = async (request: Request, binding: Artifacts, namespace: string, lastLandings: LastLandings): Promise<Response> => {
  const path = new URL(request.url).pathname;
  if (path.startsWith("/api/artifacts/")) {
    const response = await handleArtifacts(request, { bindings: { [namespace]: binding as unknown as ArtifactsWorkerBinding }, basePath: "/api/artifacts" });
    return request.method === "GET" && /^\/api\/artifacts\/namespaces\/[^/]+\/repos$/.test(path) ? withLastLandings(response, lastLandings) : response;
  }
  if (request.method !== "GET" && request.method !== "HEAD") return new Response("Method not allowed", { status: 405 });
  page ??= JSON.parse(built) as NonNullable<typeof page>;
  const file = page.files[path];
  if (file !== undefined) {
    const etag = buildTag();
    const headers = { etag, "cache-control": "private, no-cache" };
    if (request.headers.get("if-none-match") === etag) return new Response(null, { status: 304, headers });
    return new Response(file, { headers: { ...headers,
      "content-type": path.endsWith(".css") ? "text/css; charset=utf-8" : "text/javascript; charset=utf-8" } });
  }
  if (path.startsWith("/repos/assets/")) return new Response("Not found", { status: 404 });
  return htmlPage(page.html, namespace);
};

/** `details`: a run's page in Cloudflare's dashboard, with `{id}`. `person`: who signed in, when Access says; only they can answer a run's question. `release`: the host's. */
const htmlPage = (html: string, namespace: string, details = "", person = "", release = "") =>
  new Response(html.replace("__EFFECT_CI_NAMESPACE__", () => escape(namespace)).replace("__EFFECT_CI_DETAILS_URL__", () => escape(details)).replace("__EFFECT_CI_PERSON__", () => escape(person)).replace("__EFFECT_CI_RELEASE__", () => escape(release)), {
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store",
      // A run's page answers its questions: no other site may show it in a frame and have it clicked.
      "content-security-policy": "frame-ancestors 'none'", "x-frame-options": "DENY" },
  });

/** A run at /runs/<id>, for a browser (run-page.tsx). */
export const runPage = (namespace: string, details?: string, person?: string, release?: string) => {
  page ??= JSON.parse(built) as NonNullable<typeof page>;
  return htmlPage(page.run, namespace, details, person, release);
};

/** An answer to a run's question, or "Run again" for one that an update closed. */
export const isAnswerRequest = (request: Request, path: string) => request.method === "POST" && /^\/runs\/[^/]+\/(?:approvals\/[^/]+|again)$/.test(path);

/** A browser opening a run (an HTML navigation), not a client reading its JSON. */
export const isRunPageRequest = (request: Request, path: string) =>
  request.method === "GET" && /^\/runs\/[^/]+$/.test(path) && (request.headers.get("accept") ?? "").includes("text/html");
