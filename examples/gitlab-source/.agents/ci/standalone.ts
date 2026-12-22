import * as CI from "@effect-ci/ci";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

class StandaloneError extends Schema.TaggedError<StandaloneError>()("StandaloneError", { message: Schema.String }) {}
const checkout = CI.step("checkout", function* () { const source = yield* CI.Source; return yield* source.checkout(); });
const verify = CI.step("verify restored GitLab source", function* () {
  const source = yield* CI.Source;
  const workspace = yield* checkout;
  if (source.reference?.kind === "git") {
    const revision = source.reference.revision;
    if (!/^[a-f0-9]{40}$/.test(revision)) return yield* new StandaloneError({ message: "Immutable Git revision required" });
    yield* workspace.exec(`test "$(git rev-parse HEAD)" = ${revision}`);
  }
  if ((yield* workspace.readFile("VERSION"))?.trim() !== "6.7.0.pre") return yield* new StandaloneError({ message: "Pinned GitLab VERSION mismatch" });
  // Commit/release the downstream container as part of normal workspace handoff.
  return workspace;
});
export default CI.on(["Push", "MergeQueue"], verify);
