import { verifyBuild } from "./verify-build.ts";
import console from "node:console";

console.log(
  JSON.stringify(
    {
      mode: "deployment-preview",
      deploymentPerformed: false,
      source: ".agents/ci/deploy.ts",
      directory: "dist",
      files: verifyBuild().files,
    },
    null,
    2,
  ),
);
