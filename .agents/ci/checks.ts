import * as CI from "@effect-ci/ci";
import { check, test, build, tutorial } from "../ci.ts";

// Supporting GitHub recipe/compatibility checks have no deployment capability.
// The native Cloudflare enrollment runs the full root CI/CD graph.
export default CI.workflow("monorepo checks", () =>
  CI.all([check(), test(), build(), tutorial()]));
