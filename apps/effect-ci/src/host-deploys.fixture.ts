// Deploys on the compiled stack, from a fake Cloudflare that answers as the live one does (kept-settings.fixture.ts).
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export interface Host { readonly images: Record<string, string>; readonly built: ReadonlyArray<string>; readonly settings: Record<string, any>; readonly live: any; readonly stderr: string }
export const deploy = (project: string, live?: unknown, env: Record<string, string> = {}): Host => {
  const { PATH, HOME } = process.env;
  const run = spawnSync(process.execPath, [fileURLToPath(new URL("./kept-settings.fixture.ts", import.meta.url))],
    { cwd: fileURLToPath(new URL("../../..", import.meta.url)), env: { PATH, HOME, SETUP_VERSION: "99.0.0", SETUP_PROJECT: project, ...env }, input: live === undefined ? "" : JSON.stringify(live), encoding: "utf8", timeout: 180_000 });
  assert.equal(run.status, 0, run.stderr);
  return { ...JSON.parse(run.stdout.trim().split("\n").at(-1)!), stderr: run.stderr };
};
/** A run of `name`'s landed main that deploys the host, as the host starts it (standalone-worker.ts). */
export const land = (project: string, name: string, live: unknown, env: Record<string, string> = {}) => deploy(project, live, { CI: "true", EFFECT_CI_SELF_DEPLOY: "1", EFFECT_CI_STATE_STORE: "cloudflare",
  EFFECT_CI_TOKEN_ISSUER: "issuer", EFFECT_CI_OPERATOR_EMAILS: "login@example.invalid", EFFECT_CI_WORKER_NAME: "effect-ci", EFFECT_CI_HOST_REPOSITORY: name, ...env });

export const repositories = (t: { after: (clean: () => void) => void }) => {
  const root = mkdtempSync(join(tmpdir(), "effect-ci-shared-host-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  /** Commits a repository whose workflow uses these Dockerfiles. */
  return (name: string, images: Record<string, string>) => {
    const directory = join(root, name);
    rmSync(directory, { recursive: true, force: true });
    mkdirSync(join(directory, ".agents"), { recursive: true });
    for (const [path, dockerfile] of Object.entries(images)) { mkdirSync(join(directory, ".agents", path)); writeFileSync(join(directory, ".agents", path, "Dockerfile"), dockerfile); }
    writeFileSync(join(directory, ".agents/ci.ts"), Object.keys(images).map(path => `CI.image(new URL("./${path}/Dockerfile", import.meta.url));\n`).join(""));
    const git = (...args: string[]) => execFileSync("git", ["-C", directory, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { stdio: "ignore" });
    git("init", "-q"); git("add", "-A"); git("commit", "-qm", "x");
    return directory;
  };
};
export const without = (all: Record<string, string>, ...gone: string[]) => Object.fromEntries(Object.entries(all).filter(([id]) => !gone.includes(id)));

/** What is left after the update that keeps nothing for a rollback any more. */
export const settled = (project: string, name: string, { live }: Host) => land(project, name, live);

/** `ci setup` in `project`, which is `name` on the host. */
export const setup = (project: string, name: string, live?: unknown, env: Record<string, string> = {}) => deploy(project, live, { EFFECT_CI_HOST_REPOSITORY: name, ...env });
