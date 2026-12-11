// The Git compatibility matrix (src/git-compat.test-support.ts) live: against
// Artifacts itself, and through a deployed host to its Artifacts. Catches what the
// local fakes do not model yet.
//
//   node apps/effect-ci/scripts/git-compat-live.ts --stage effect-ci [--namespace effect-ci]
//     [--targets artifacts,host] [--only <regex>] [--git /path/to/git] [--concurrency 4] [--keep]
//
// Personal account only: the host must be *.ericclemmons.workers.dev, and `cf` must be
// signed in to account 0db135ec… . Sign-in comes from ~/.config/effect-ci/<stage>.env
// (EFFECT_CI_REMOTE_URL + an Access service token). Every run makes scratch repositories
// (git-compat-<id>) and deletes them at the end unless --keep.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { matrixTable, runMatrix, type Result, type Target } from "../src/git-compat.test-support.ts";

const personalAccount = "0db135ec469e2f216fcea26426f29755";
const { values } = parseArgs({ options: {
  stage: { type: "string", default: "effect-ci" }, namespace: { type: "string" }, targets: { type: "string", default: "artifacts,host" },
  only: { type: "string" }, git: { type: "string" }, concurrency: { type: "string", default: "4" }, keep: { type: "boolean", default: false },
  out: { type: "string" },
} });
const stage = values.stage!;
const namespace = values.namespace ?? stage;
const targets = values.targets!.split(",");

const env = Object.fromEntries(readFileSync(join(homedir(), ".config/effect-ci", `${stage}.env`), "utf8").split("\n")
  .filter(line => /^[A-Z_]+=/.test(line)).map(line => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1).replace(/^["']|["']$/g, "")]));
const origin = new URL(env.EFFECT_CI_REMOTE_URL!).origin;
if (!/^https:\/\/[a-z0-9-]+\.ericclemmons\.workers\.dev$/.test(origin)) throw new Error(`${origin} is not a personal-account host`);
const whoami = JSON.parse(execFileSync("cf", ["whoami"], { encoding: "utf8" })) as { accounts?: Array<{ id: string }> };
if (!whoami.accounts?.some(account => account.id === personalAccount)) throw new Error("cf is not signed in to the personal account");

const cf = (...args: string[]) => execFileSync("cf", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, CLOUDFLARE_ACCOUNT_ID: personalAccount } });
const created: Array<{ name: string; namespace: string }> = [];
const createRepo = (inNamespace: string, name: string) => {
  const repo = JSON.parse(cf("artifacts", "namespaces", "repos", "create", inNamespace, "--name", name)) as { remote: string; token: string };
  created.push({ name, namespace: inNamespace });
  return { remote: repo.remote, bearer: [`http.extraHeader=Authorization: Bearer ${repo.token}`] };
};

/** The host's Access token for the service token in the env file (what `effect-ci git-credential` sends). */
const hostToken = async () => {
  const response = await fetch(`${origin}/`, { redirect: "manual",
    headers: { "cf-access-client-id": env.CF_ACCESS_CLIENT_ID!, "cf-access-client-secret": env.CF_ACCESS_CLIENT_SECRET! } });
  const token = /CF_Authorization=([\w-]+\.[\w-]+\.[\w-]+)/.exec(response.headers.getSetCookie().join(";"))?.[1];
  if (!token) throw new Error(`no Access token from ${origin} (${response.status})`);
  return token;
};

const id = `${Date.now().toString(36)}`;
const columns: Array<{ title: string; results: Result[] }> = [];
const log = (result: Result) => console.error(`${result.ok ? "✓" : "✗"} ${result.target}: ${result.case} (${(result.ms / 1000).toFixed(1)}s)${result.ok ? "" : `\n${result.detail}`}`);
try {
  const gitVersion = execFileSync(values.git ?? "git", ["--version"], { encoding: "utf8" }).trim();
  console.error(`${gitVersion}; host ${origin}, namespace ${namespace}`);
  if (targets.includes("artifacts")) {
    const repo = createRepo("default", `git-compat-${id}-direct`);
    const target: Target = { name: "artifacts", remote: repo.remote, seed: repo.remote, config: repo.bearer, seedConfig: repo.bearer };
    // Artifacts takes one push per repository at a time: one case at a time.
    columns.push({ title: "live Artifacts", results: await runMatrix(target, { ...(values.git ? { git: values.git } : {}),
      ...(values.only ? { only: new RegExp(values.only) } : {}), concurrency: 1, timeoutMs: 300_000, onResult: log }) });
  }
  if (targets.includes("host")) {
    // The repository exists before the host sees it, so main can be set up behind the gate.
    const name = `git-compat-${id}-host`;
    const repo = createRepo(namespace, name);
    const basic = Buffer.from(`effect-ci:${await hostToken()}`).toString("base64");
    const target: Target = { name: "host", remote: `${origin}/git/${name}.git`, seed: repo.remote, seedConfig: repo.bearer,
      config: [`http.extraHeader=Authorization: Basic ${basic}`], host: "any" };
    columns.push({ title: `live host (${stage})`, results: await runMatrix(target, { ...(values.git ? { git: values.git } : {}),
      ...(values.only ? { only: new RegExp(values.only) } : {}), concurrency: Number(values.concurrency), timeoutMs: 900_000, onResult: log }) });
  }
} finally {
  for (const repo of values.keep ? [] : created) {
    try { cf("artifacts", "namespaces", "repos", "delete", repo.name, "--namespace", repo.namespace, "--force"); }
    catch (error) { console.error(`could not delete ${repo.namespace}/${repo.name}: ${String(error)}`); }
  }
  if (values.keep) console.error(`kept: ${created.map(repo => `${repo.namespace}/${repo.name}`).join(", ")}`);
}
const table = matrixTable(columns);
console.log(table);
const out = values.out ?? join(tmpdir(), `git-compat-live-${id}.json`);
writeFileSync(out, JSON.stringify(columns, null, 2));
console.error(`results: ${out}`);
process.exitCode = columns.some(column => column.results.some(result => !result.ok)) ? 1 : 0;
