import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readdirSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

const template = resolve("examples/vite-react-cloudflare");

test("the tiged starter installs, checks and builds outside the monorepo; lint keeps build output", { timeout: 300_000 }, () => {
  // Copy what tiged would copy: tracked files, no install or build state.
  const root = realpathSync(mkdtempSync(join(tmpdir(), "effect-ci-starter-test-")));
  cpSync(template, root, { recursive: true, filter: path => !/(?:^|\/)(?:node_modules|dist|\.cloudflare|\.wrangler)(?:\/|$)/.test(path) });
  const environment = Object.fromEntries(Object.entries(process.env)
    .filter(([name]) => !name.startsWith("GITHUB_") && !name.startsWith("EFFECT_CI_")));
  const run = (command: string, args: string[]) => {
    const result = spawnSync(command, args, { cwd: root, env: { ...environment, CI: "true" }, encoding: "utf8", timeout: 180_000, maxBuffer: 8 * 1024 * 1024 });
    assert.equal(result.status, 0, `${command} ${args.join(" ")}\n${result.stdout}${result.stderr}${String(result.error ?? "")}`);
    return result;
  };
  assert.ok(!readdirSync(root).some(name => /^wrangler\./.test(name)), "cloudflare.config.ts replaces Wrangler configuration");
  run("pnpm", ["install", "--no-frozen-lockfile", "--prefer-offline"]);
  run("pnpm", ["exec", "vp", "check"]);
  run("pnpm", ["exec", "vp", "build"]);
  const output = join(root, ".cloudflare/output");
  assert.ok(existsSync(output), "vp build writes .cloudflare/output");
  // Loading vite.config.ts for lint must not run the Cloudflare plugin's
  // output cleanup; lazyPlugins keeps it out of lint, fmt and check.
  run("pnpm", ["exec", "vp", "lint"]);
  run("pnpm", ["exec", "vp", "check"]);
  assert.ok(existsSync(output), "vp lint and vp check keep .cloudflare/output");
});
