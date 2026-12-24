// The self-hosted Worker itself with a run that asks two questions, behind a stand-in for Cloudflare Access: it signs who
// `visitor` is, as Access does at its edge, and hands the request to the host.
import { realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { exportJWK, generateKeyPair, SignJWT } from "jose";

const require = createRequire(import.meta.url);
const plugin = realpathSync(new URL("../node_modules/@cloudflare/vite-plugin", import.meta.url));
const { build } = require(require.resolve("esbuild", { paths: [plugin] }));
const { Miniflare } = require(require.resolve("miniflare", { paths: [plugin] }));

const issuer = "https://acme.cloudflareaccess.com", audience = "a".repeat(64);
const commit = "0ef2dfdb845cd1a2b3c4d5e6f708192a3b4c5d6e";

const worker = `
  import { WorkflowEntrypoint } from "cloudflare:workers";
  import { approvalEventType } from "@effect-ci/github-cloudflare/worker";
  import host from "./standalone-worker.ts";
  // Asks as github-cloudflare's approval handler does.
  export class EffectCIWorkflow extends WorkflowEntrypoint {
    async run({ instanceId }, step) {
      const answers = [];
      for (const [name, title] of [["deploy", "Ship to staging?"], ["announce", "Ship to production?"]]) {
        const requestId = "ci:" + name + ":" + name;
        await step.do("approval:request:" + name + ":" + name, async () => ({ approval: { requestId, stepId: name, title, summary: "3 commits since the last one", path: "runs/" + instanceId + "/approvals/" + encodeURIComponent(requestId) } }));
        const { decision, actor } = (await step.waitForEvent("approval:" + name + ":" + name, { type: await approvalEventType(requestId), timeout: "1 hour" })).payload;
        await step.do("approval:answered:" + name + ":" + name, async () => ({ answered: { requestId, decision, actor } }));
        answers.push(decision + " by " + actor);
        if (decision === "rejected") break;
      }
      return { answers };
    }
  }
  export default { async fetch(request, env, context) {
    const { pathname } = new URL(request.url);
    if (pathname.startsWith("/start/")) { await context.exports.EffectCIWorkflow.create({ id: pathname.slice(7), params: { repository: "https://artifacts.invalid/git/ns/app.git", ref: "refs/heads/release", revision: "${commit}" } }); return new Response(); }
    if (pathname.startsWith("/output/")) return Response.json(await (await context.exports.EffectCIWorkflow.get(pathname.slice(8))).status());
    // On a host without Access in front there is no \`access\`, whatever a header says. \`x-access\`: it is, but sends no token along.
    const access = request.headers.has("cf-access-jwt-assertion") || request.headers.has("x-access") ? { aud: env.EFFECT_CI_ACCESS_AUD } : undefined;
    return host.fetch(request, env, { access, exports: context.exports, waitUntil: work => context.waitUntil(work), passThroughOnException() {} });
  } };`;

/** `page`: the built page (repo-browser/dist/page.txt). */
export const answerHost = async ({ port = 0, page = JSON.stringify({ run: '<meta name="effect-ci-person" content="__EFFECT_CI_PERSON__"><meta name="effect-ci-release" content="__EFFECT_CI_RELEASE__">', files: {} }),
  contents = worker, objects = [] as ReadonlyArray<string>, release = "", persist = "" } = {}) => {
  const team = await generateKeyPair("RS256"), key = { ...await exportJWK(team.publicKey), kid: "team", alg: "RS256" };
  const bundle = await build({ stdin: { contents, resolveDir: new URL(".", import.meta.url).pathname, loader: "ts" },
    bundle: true, write: false, format: "esm", target: "esnext", platform: "neutral", conditions: ["workerd", "import"], external: ["cloudflare:*", "node:*"], logLevel: "error",
    plugins: [{ name: "page", setup(build: { onResolve: Function; onLoad: Function }) {
      build.onResolve({ filter: /repo-browser\/dist\/page\.txt$/ }, () => ({ path: "page.txt", namespace: "page" }));
      build.onLoad({ filter: /.*/, namespace: "page" }, () => ({ loader: "text", contents: page }));
    } }] });
  const options = (release: string) => ({ port, ...(persist ? { resourcePersistencePath: persist } : {}), workers: [{ config: { name: "answers", compatibilityDate: "2026-10-07", compatibilityFlags: ["nodejs_compat"],
    manifest: { mainModule: "index.js", modules: { "index.js": { type: "esm", contents: bundle.outputFiles[0].text } } },
    exports: { EffectCIWorkflow: { type: "workflow", name: "answers" }, ...Object.fromEntries(objects.map(name => [name, { type: "durable-object", storage: "sqlite" }])) },
    env: { EFFECT_CI_ACCESS_ISSUER: { type: "text", value: issuer }, EFFECT_CI_ACCESS_AUD: { type: "text", value: audience },
      ...(release ? { EFFECT_CI_CLI_VERSION: { type: "text", value: release } } : {}) },
  }, dev: { outboundService: { type: "fetcher", handler: async () => Response.json({ keys: [key] }) } } }] });
  let runtime = new Miniflare(options(release));
  /** What Access adds to a visitor's request: its signed token, and the header that only repeats it. */
  const visitor = async (claims: { readonly email?: string; readonly common_name?: string }): Promise<Record<string, string>> => ({
    "cf-access-jwt-assertion": await new SignJWT(claims).setProtectedHeader({ alg: "RS256", kid: "team" }).setIssuer(issuer).setAudience(audience).setIssuedAt().setExpirationTime("1h").sign(team.privateKey),
    ...(claims.email ? { "cf-access-authenticated-user-email": claims.email } : {}) });
  return { get runtime() { return runtime; }, visitor,
    /** Another release of the host, with everything it stored. */
    update: async (release: string) => { await runtime.dispose(); runtime = new Miniflare(options(release)); } };
};
