// Deploy (or update) a standalone Effect CI host from this repository's source,
// and lock it behind Cloudflare Access.
//
//   cf auth login
//   node deploy.ts [--name <worker>] [--email you@example.com]... [--no-deploy-credentials]
//   node deploy.ts --remove
//
// The same steps as `pnpx effect-ci setup` (packages/cli/src/setup.ts), except
// that `cf deploy` builds the Worker from source here, so local changes and
// EFFECT_CI_DOCKERFILE apply. `effect-ci setup` deploys the bundle prebuilt into
// the npm package.
import { fileURLToPath } from "node:url";
import { runSetup } from "../../packages/cli/src/setup.ts";

if (process.env.EFFECT_CI_PROFILE === "demo") throw Error("deploy.ts deploys the standalone host. Use `pnpm run deploy:demo` for the demo host.");
await runSetup(process.argv.slice(2), { source: { kind: "source", app: fileURLToPath(new URL(".", import.meta.url)) }, format: "text" });
