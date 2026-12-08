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
  EFFECT_CI_OPERATOR_EMAILS: "operator@example.invalid", EFFECT_CI_DEPLOY_CREDENTIALS: "false",
});
globalThis.fetch = async () => { throw Error("Stack compilation must not call Cloudflare"); };
try {
  const stack = await Effect.runPromise(hostStack({ kind: "source", app: fileURLToPath(new URL("..", import.meta.url)) }).pipe(
    Effect.provideService(Stage, "fixture"), Effect.provide(Alchemist.layer()),
    Effect.provideService(Logger.LogToStderr, true), Effect.scoped,
  ));
  const host = stack.resources.Host!.Props;
  const bindings = stack.bindings.Host!.flatMap(binding => binding.data.bindings ?? []);
  console.log(JSON.stringify({
    name: host.name, main: host.main, root: host.env.EFFECT_CI_PROJECT_ROOT,
    instance: host.env.EFFECT_CI_INSTANCE_TYPE, image: host.env.EFFECT_CI_WORKSPACE_IMAGE,
    concurrency: stack.resources.Run!.Props.concurrency,
    event: stack.resources.PushEvents!.Props.triggers[0].type,
    namespace: stack.resources.PushEvents!.Props.triggers[0].filter.namespace,
    services: bindings.filter(binding => binding.type === "service"),
    workflows: bindings.filter(binding => binding.type === "workflow"),
    dockerfile: stack.resources.workspace!.Props.dockerfile,
  }));
} finally {
  rmSync(directory, { recursive: true, force: true });
}
