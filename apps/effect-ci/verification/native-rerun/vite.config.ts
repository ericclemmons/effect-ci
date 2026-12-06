import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";
import { prepareStandaloneRuntime } from "../../standalone-runtime.ts";

// The workspace image is ../../Dockerfile.standalone, which copies the packaged
// CLI runtime. Package it once per process, before the image build.
let prepared = false;
export default defineConfig({ plugins: [{
  name: "effect-ci-standalone-runtime",
  configResolved() { if (!prepared) { prepared = true; prepareStandaloneRuntime(); } },
}, cloudflare()] });
