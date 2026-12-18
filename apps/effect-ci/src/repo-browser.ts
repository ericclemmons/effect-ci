// The host's repository browser: the Kumo Artifacts block (repo-browser/) at
// /repos, reading this host's Artifacts namespace through a read-only proxy at
// /api/artifacts. The caller checks Access first; nothing here writes.
import { handleArtifacts, type ArtifactsWorkerBinding } from "@cloudflare/artifacts/server";
import built from "../repo-browser/dist/page.txt";

const escape = (text: string) => text.replace(/[&<>"']/g, (character) => `&#${character.charCodeAt(0)};`);

let page: { readonly html: string; readonly files: Readonly<Record<string, string>> } | undefined;

export const isRepoBrowserRoute = (path: string) =>
  path === "/repos" || path.startsWith("/repos/") || path.startsWith("/api/artifacts/");

export const repoBrowser = (request: Request, binding: Artifacts, namespace: string): Promise<Response> | Response => {
  const path = new URL(request.url).pathname;
  if (path.startsWith("/api/artifacts/"))
    return handleArtifacts(request, { bindings: { [namespace]: binding as unknown as ArtifactsWorkerBinding }, basePath: "/api/artifacts" });
  if (request.method !== "GET" && request.method !== "HEAD") return new Response("Method not allowed", { status: 405 });
  page ??= JSON.parse(built) as NonNullable<typeof page>;
  const file = page.files[path];
  if (file !== undefined)
    // Built file names carry a content hash.
    return new Response(file, { headers: {
      "content-type": path.endsWith(".css") ? "text/css; charset=utf-8" : "text/javascript; charset=utf-8",
      "cache-control": "private, max-age=31536000, immutable",
    } });
  if (path.startsWith("/repos/assets/")) return new Response("Not found", { status: 404 });
  return new Response(page.html.replace("__EFFECT_CI_NAMESPACE__", escape(namespace)), {
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
  });
};
