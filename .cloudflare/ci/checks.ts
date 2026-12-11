import * as CI from "@effect-ci/ci";
import * as Effect from "effect/Effect";
import { check, test, build, tutorial } from "./workflow.ts";

// Supporting GitHub recipe/compatibility checks have no deployment capability.
// The native Cloudflare enrollment runs the full root CI/CD graph.
export default CI.workflow("monorepo checks", () =>
  Effect.validate([check(), test(), build(), tutorial()], (action) => action, { concurrency: "unbounded", discard: true }));
