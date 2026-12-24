// Compile the actual stack without planning/applying resources or using cloud credentials.
import { hostStack } from "../infrastructure.ts";
import * as Alchemist from "alchemy/Alchemist";
import { Stage } from "alchemy/Stage";
import * as Effect from "effect/Effect";
import * as Logger from "effect/Logger";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const directory = mkdtempSync(join(tmpdir(), "effect-ci-stack-"));
Object.assign(process.env, {
  ALCHEMY_DIR: directory, ALCHEMY_STATE_PASSPHRASE: "fixture-only",
  CLOUDFLARE_API_TOKEN: "fixture-only", CLOUDFLARE_ACCOUNT_ID: "0".repeat(32),
  EFFECT_CI_OPERATOR_EMAILS: "operator@example.invalid", EFFECT_CI_TOKEN_ISSUER: "fixture-only",
});
// The token resources read the user and permission groups to compile their policies, and setup
// lists R2 buckets to learn whether R2 is on; the host's address needs the account's subdomain. Nothing else may
// call Cloudflare. Alchemy asks again for 23 s when a call fails: a call missing here makes each compile that slow.
const user = { id: "1".repeat(32) };
const groups = ["API Tokens Write", "Workers Scripts Write", "Workers Containers Write", "Cloudchamber Write",
  "Access: Apps and Policies Write", "Access: Service Tokens Write", "Artifacts Write", "Secrets Store Write", "Workers R2 Storage Write", "Account Settings Read",
].map((name, index) => ({ id: String(index).padStart(32, "0"), name, scopes: ["com.cloudflare.api.user", "com.cloudflare.api.account"] }));
globalThis.fetch = async (input: string | URL | Request) => {
  const { hostname, pathname } = new URL(input instanceof Request ? input.url : input);
  // A source deploy asks npm whether its CLI version is published yet (published-cli.ts): it is.
  if (hostname === "registry.npmjs.org") return Response.json({ name: "effect-ci", version: pathname.split("/").pop() });
  const result = pathname === "/client/v4/user" ? user : pathname === "/client/v4/user/tokens/permission_groups" ? groups
    : pathname === `/client/v4/accounts/${"0".repeat(32)}/r2/buckets` ? { buckets: [] }
    : pathname === `/client/v4/accounts/${"0".repeat(32)}/workers/subdomain` ? { subdomain: "acme" } : undefined;
  if (!result) throw Error(`Stack compilation must not call Cloudflare (${pathname})`);
  return Response.json({ success: true, errors: [], messages: [], result });
};
try {
  const stack = await Effect.runPromise(hostStack({ kind: "source", app: fileURLToPath(new URL("..", import.meta.url)) }).pipe(
    Effect.provideService(Stage, "fixture"), Effect.provide(Alchemist.layer()),
    Effect.provideService(Logger.LogToStderr, true), Effect.scoped,
  ));
  const host = stack.resources.Host!.Props;
  const bindings = stack.bindings.Host!.flatMap(binding => binding.data.bindings ?? []);
  console.log(JSON.stringify({
    name: host.name, main: host.main, root: host.env.EFFECT_CI_PROJECT_ROOT,
    instance: host.env.EFFECT_CI_INSTANCE_TYPE, image: host.env.EFFECT_CI_WORKSPACE_IMAGE, dependencyImages: host.env.EFFECT_CI_DEPENDENCY_IMAGES,
    concurrency: stack.resources.Run!.Props.concurrency,
    event: stack.resources.PushEvents!.Props.triggers[0].type,
    namespace: stack.resources.PushEvents!.Props.triggers[0].filter.namespace,
    services: bindings.filter(binding => binding.type === "service"),
    workflows: bindings.filter(binding => binding.type === "workflow"),
    dockerfile: stack.resources.workspace!.Props.dockerfile,
    tokens: Object.entries(stack.resources).filter(([, resource]) => String((resource as { Type?: unknown }).Type).startsWith("Cloudflare.ApiToken."))
      .map(([id, resource]) => `${(resource as { Type: string }).Type.slice("Cloudflare.ApiToken.".length)} ${id}`).sort(),
    tokenEnv: ["CLOUDFLARE_TOKEN_ISSUER", "CLOUDFLARE_CONTAINERS_TOKEN"].filter(name => name in host.env),
  }));
} finally {
  rmSync(directory, { recursive: true, force: true });
}
