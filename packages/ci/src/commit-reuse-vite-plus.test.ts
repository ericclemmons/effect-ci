import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import * as Effect from "effect/Effect";
import * as CI from "./index.ts";
import * as CIInternal from "./internal.ts"

// A check reused by commit is signed for its exact command on a clean checkout. Routing its
// commands through Vite+ changed the signed command and wrote an untracked vite.config.js while
// it ran, so no evidence was recorded and the next run executed the check again.
test("a check reused by commit runs its commands as is, even with Vite+", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "effect-ci-commit-reuse-"));
  try {
    writeFileSync(join(cwd, "package.json"), JSON.stringify({ name: "fixture", private: true }));
    mkdirSync(join(cwd, "node_modules"));
    const run = async (verified: boolean) => {
      const executed: Array<string> = [], looked: Array<string> = [], recorded: Array<string> = [];
      const check = CI.check("verified lint", () => function* () {
        yield* CI.Workspace.local(cwd).exec("node --check app/index.js");
      }, { reuse: { scope: "commit" } });
      const result = await Effect.runPromise(CI.run(CI.workflow("verification-evidence", () => check()), {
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
