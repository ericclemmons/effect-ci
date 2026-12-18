// The signed-in landing page at `/` of a self-hosted Effect CI host: which host
// this is, which effect-ci it runs, and how to start using it.
export const docsUrl = "https://effect-ci-docs.ericclemmons.workers.dev/walkthrough/";

const escape = (text: string) =>
  text.replace(/[&<>"']/g, (character) => `&#${character.charCodeAt(0)};`);

export const hostHome = (request: Request, version: string | undefined): Response => {
  const url = new URL(request.url);
  const home = {
    host: url.host,
    url: url.origin,
    version: version || "unknown",
    status: "ready",
    nextSteps: [`effect-ci login ${url.origin}`, "effect-ci push"],
    docs: docsUrl,
    repositories: `${url.origin}/repos`,
  };
  if (request.headers.get("accept")?.includes("application/json")) return Response.json(home);
  const steps = home.nextSteps.map((step) => `<pre><code>${escape(step)}</code></pre>`).join("\n");
  return new Response(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Effect CI · ${escape(home.host)}</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:40rem;margin:3rem auto;padding:0 1rem}pre{background:#8881;padding:.5rem .75rem;border-radius:6px;overflow-x:auto}</style>
</head><body>
<h1>Effect CI</h1>
<p><strong>${escape(home.host)}</strong> · effect-ci ${escape(home.version)} · ${home.status}</p>
<p><a href="/repos">Browse repositories</a></p>
<h2>Next steps</h2>
<p>From your project:</p>
${steps}
<p><a href="${docsUrl}">Read the walkthrough</a></p>
</body></html>
`, { headers: { "content-type": "text/html; charset=utf-8" } });
};
