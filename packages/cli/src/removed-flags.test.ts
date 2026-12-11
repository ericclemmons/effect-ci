import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "node:http";
import { execFileSync, spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

test("run's removed remote flags fail with a one-line hint and never reach the host", async () => {
  const directory = await mkdtemp(join(tmpdir(), "effect-ci-removed-flags-"));
  const server = createServer();
  let requests = 0;
  try {
    await writeFile(join(directory, "ci.ts"), `import * as CI from ${JSON.stringify(fileURLToPath(new URL("../../ci/src/index.ts", import.meta.url)))};export default CI.workflow('fixture',function*(){});`);
    await writeFile(join(directory, ".env.production"), "EFFECT_CI_REMOTE_URL=http://127.0.0.1:1\n");
    for (const args of [["init", "-q"], ["config", "user.name", "Fixture"], ["config", "user.email", "fixture@example.invalid"],
      ["add", "ci.ts"], ["commit", "-qm", "fixture"], ["remote", "add", "origin", "https://github.com/example/project.git"]])
      execFileSync("git", args, { cwd: directory });
    server.on("request", (_request, response) => { requests++; response.end("{}"); });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address(); assert.ok(address && typeof address !== "string");
    const run = (args: string[]) => new Promise<{ code: number | null; output: string }>((resolve, reject) => {
      const child = spawn(process.execPath, [fileURLToPath(new URL("./effect-ci.ts", import.meta.url)), ...args], {
        cwd: directory, env: { ...process.env, GITHUB_ACTIONS: "false", EFFECT_CI_OIDC_TOKEN: "",
          ACTIONS_ID_TOKEN_REQUEST_URL: "", ACTIONS_ID_TOKEN_REQUEST_TOKEN: "",
          EFFECT_CI_REMOTE_URL: `http://127.0.0.1:${address.port}`, EFFECT_CI_REMOTE_TOKEN: "fixture-token",
          EFFECT_CI_REMOTE_PROFILE: join(directory, "no-profile.json"), CF_ACCESS_TOKEN: "", CF_ACCESS_CLIENT_ID: "", CF_ACCESS_CLIENT_SECRET: "" },
      });
      let output = ""; child.stdout.on("data", chunk => { output += chunk; }); child.stderr.on("data", chunk => { output += chunk; });
      child.on("error", reject); child.on("close", code => resolve({ code, output }));
    });
    const workflow = ["--workflow", join(directory, "ci.ts")];
    const previous = "11111111-1111-4111-8111-111111111111";
    for (const [args, message] of [
      [["run", "test", "--remote"], "--remote was removed: `effect-ci push` runs the commit on your host"],
      [["run", "--remote", ...workflow], "--remote was removed: `effect-ci push` runs the commit on your host"],
      [["plan", "--remote"], "--remote was removed: `effect-ci push` runs the commit on your host"],
      [["run", "build", "--local", ...workflow], "--local was removed: `effect-ci run` always runs where you invoke it"],
      [["run", "test", "--rerun-from", previous, ...workflow], "--rerun-from was removed: `effect-ci push` runs the commit on your host"],
      [["--env-file", ".env.production", "run", "build"], "--env-file was removed: `effect-ci run` uses this shell's environment; pass host settings to `effect-ci push --env-file <path>`"],
      [["run", "build", "--env-file=.env.production", ...workflow], "--env-file was removed: `effect-ci run` uses this shell's environment; pass host settings to `effect-ci push --env-file <path>`"],
      [["doctor", "--remote"], "--remote was removed: `effect-ci doctor` checks host access"],
    ] as const) {
      const text = await run([...args, "--format=text"]);
      assert.equal(text.code, 2, text.output);
      assert.equal(text.output, `Error [CI_USAGE_ERROR]: ${message}\n`);
      const json = await run([...args, "--format=json"]);
      assert.equal(json.code, 2, json.output);
      assert.deepEqual(JSON.parse(json.output).error, { code: "CI_USAGE_ERROR", message });
    }
    assert.equal(requests, 0);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  }
});
