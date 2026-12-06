import * as CI from "@effect-ci-testbed/ci";
import type { TrustedEvidence } from "@effect-ci-testbed/ci/input-evidence-match";
import * as Effect from "effect/Effect";

// Outside the checkout, so it never changes a traced directory listing.
const trustedEvidencePath = "/tmp/effect-ci-trusted-evidence.json";

export const standaloneContainerOptions = {
  image: "workspace",
  loginShell: false,
  readyCommand: "/usr/local/bin/node -e 'if(process.getuid()!==1000)process.exit(1)'",
} as const;

/** Host chooses checkout/root; authored workflow discovery and execution happen
 * only in the unprivileged workspace through the same CLI used locally. */
export function standaloneProgram(root: string, targets: ReadonlyArray<string> = [], workflow?: string, verbose?: 1 | 2, force?: true,
  trusted?: () => Promise<ReadonlyArray<TrustedEvidence>>) {
  const relativePath = (value: string) => value.length <= 1024 && /^[a-zA-Z0-9_@./-]+$/.test(value) &&
    value.split("/").every(part => part !== "" && part !== "." && part !== "..");
  if ((root !== "." && !relativePath(root)) || (workflow !== undefined && workflow !== "." && !relativePath(workflow))) {
    throw new Error("Invalid project path");
  }
  // Validate even for direct workflow-binding callers, before touching a workspace.
  if (targets.length > 16 || new Set(targets).size !== targets.length ||
      targets.some(target => !/^[a-zA-Z0-9][a-zA-Z0-9:._-]{0,63}$/.test(target))) {
    throw new Error("Invalid project goals");
  }
  const checkout = CI.action(
    "checkout",
    () =>
      function* () {
        const source = yield* CI.Source;
        const workspace = yield* source.checkout();
        return workspace;
      },
  );
  const install = CI.action(
    "install",
    () =>
      function* () {
        const repository = yield* checkout();
        const workspace = root === "." ? repository : repository.directory(root);
        const packageJson = yield* workspace.readFile("package.json");
        if (packageJson === undefined) return workspace;
        const pm = yield* CI.PackageManager.JavaScript(workspace);
        yield* pm.install();
        return workspace;
      },
  );
  const run = CI.action("project workflow", () => function* () {
    const workspace = yield* install();
    // A push without an authored workflow runs the project's usual CI scripts.
    let goals = targets;
    if (!goals.length && !workflow && (yield* workspace.readFile(".cloudflare/ci/workflow.ts")) === undefined &&
        (yield* workspace.readFile(".cloudflare/ci/ci.ts")) === undefined) {
      const manifest = yield* workspace.readFile("package.json");
      const scripts = manifest === undefined ? {} : (JSON.parse(manifest) as { scripts?: Record<string, unknown> }).scripts ?? {};
      goals = ["check", "lint", "test", "build"].filter(name => typeof scripts[name] === "string");
    }
    // Evidence from receipts this host signed and verified. The CLI reads it once at
    // startup, before any project module, and reuses a `reuse: true` check only when
    // this checkout still has every input it names.
    const evidence = trusted && !force ? yield* Effect.promise(trusted) : [];
    if (evidence.length) {
      const body = JSON.stringify(evidence);
      if (body.includes("EFFECT_CI_EOF")) throw new Error("Unexpected evidence");
      yield* workspace.exec(`cat > ${trustedEvidencePath} <<'EFFECT_CI_EOF'\n${body}\nEFFECT_CI_EOF`, { diagnostic: true });
    }
    // Explicit local execution cannot recurse into the host's remote endpoint.
    return yield* workspace.exec([
      ...(evidence.length ? [`EFFECT_CI_TRUSTED_EVIDENCE=${trustedEvidencePath}`] : []),
      "node /opt/effect-ci/src/hosted.ts run", ...goals,
      ...(workflow ? [`--workflow=${workflow}`] : []),
      // Its stderr logs return in this step's output, in order, on the remote event stream.
      ...(verbose === 2 ? ["-vv"] : verbose === 1 ? ["-v"] : []),
      ...(force ? ["--force"] : []),
      "--local --format=text"].join(" "));
  });
  return {
    workflow: CI.workflow("hosted-ci", () => run()),
  };
}
