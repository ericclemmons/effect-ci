import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import * as Effect from "effect/Effect";
import * as CI from "./index.ts";
import * as CIInternal from "./internal.ts"

// Evidence for a check is keyed by the command the step wrote. A command that is not a package
// script runs as is, even with Vite+, and leaves no untracked vite.config.js behind.
test("a check is looked up and recorded by its own command, even with Vite+", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "effect-ci-commit-reuse-"));
  try {
    writeFileSync(join(cwd, "package.json"), JSON.stringify({ name: "fixture", private: true }));
    mkdirSync(join(cwd, "node_modules"));
    const run = async (verified: boolean) => {
      const executed: Array<string> = [], looked: Array<string> = [], recorded: Array<string> = [];
      const check = CI.step("verified lint", function* () {
        yield* CI.Workspace.local(cwd).exec("node --check app/index.js");
      }).pipe(CI.check);
      const result = await Effect.runPromise(CI.run(CI.workflow("verification-evidence", () => check), {
        output: "silent",
        executor: { execute: ({ command }) => Effect.sync(() => {
          executed.push(command);
          assert.equal(existsSync(join(cwd, "vite.config.js")), false);
          return { exitCode: 0, stdout: "", stderr: "" };
        }) },
        checkCache: {
          lookup: ({ command }) => Effect.sync(() => { looked.push(command); return verified; }),
          record: ({ command }) => Effect.sync(() => { recorded.push(command); }),
        },
      }).pipe(Effect.provideService(CIInternal.VitePlusAvailable, () => true)));
      return { executed, looked, recorded, status: result.plan.nodes.find(node => node.id === "verified lint")?.status };
    };

    assert.deepEqual(await run(false), {
      executed: ["node --check app/index.js"],
      looked: ["node --check app/index.js"],
      recorded: ["node --check app/index.js"],
      status: "complete",
    });
    assert.deepEqual(await run(true), {
      executed: [],
      looked: ["node --check app/index.js"],
      recorded: [],
      status: "verified",
    });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
