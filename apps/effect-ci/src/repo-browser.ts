// The host's repository browser: the Kumo Artifacts block (repo-browser/) at
// /repos, reading this host's Artifacts namespace through a read-only proxy at
// /api/artifacts. The caller checks Access first; nothing here writes.
import { handleArtifacts, type ArtifactsWorkerBinding } from "@cloudflare/artifacts/server";
import built from "../repo-browser/dist/page.txt";

const escape = (text: string) => text.replace(/[&<>"']/g, (character) => `&#${character.charCodeAt(0)};`);

let page: { readonly html: string; readonly files: Readonly<Record<string, string>> } | undefined;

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

export const repoBrowser = (request: Request, binding: Artifacts, namespace: string): Promise<Response> | Response => {
  const path = new URL(request.url).pathname;
  if (path.startsWith("/api/artifacts/"))
    return handleArtifacts(request, { bindings: { [namespace]: binding as unknown as ArtifactsWorkerBinding }, basePath: "/api/artifacts" });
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
  return repoBrowserPage(namespace);
};

/** The app's page. It also draws a run at /runs/<id> for a browser (run-page.tsx). */
export const repoBrowserPage = (namespace: string) => {
  page ??= JSON.parse(built) as NonNullable<typeof page>;
  return new Response(page.html.replace("__EFFECT_CI_NAMESPACE__", escape(namespace)), {
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
  });
};

/** A browser opening a run (an HTML navigation), not a client reading its JSON. */
export const isRunPageRequest = (request: Request, path: string) =>
  request.method === "GET" && /^\/runs\/[^/]+$/.test(path) && (request.headers.get("accept") ?? "").includes("text/html");
