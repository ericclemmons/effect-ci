import { cloudflare } from "@cloudflare/vite-plugin"
import { defineConfig } from "vite"
import { hostProfile } from "./host-profile.ts"
import { prepareStandaloneRuntime } from "./standalone-runtime.ts"

// configResolved runs once per Vite environment; package and build once per process.
let prepared = false

export default defineConfig({
  plugins: [{
    name: "effect-ci-standalone-runtime",
    configResolved() {
      if (prepared) return
      prepared = true
      // Only the demo's Dockerfile.standalone images copy this runtime. The
      // self-host installs the published CLI in the managed image instead.
      if (hostProfile(process.env).profile === "demo") prepareStandaloneRuntime()
    },
  }, cloudflare(), {
    name: "effect-ci-workflow-source",
    enforce: "post",
    config(config) {
      // The CF plugin denies all .cloudflare files. ci/ is authored source,
      // not generated state. Keep every other deny (especially secrets).
      const fs = config.server?.fs;
      if (fs?.deny) fs.deny = fs.deny.map(pattern => pattern === "**/.cloudflare/**"
        ? "**/.cloudflare/!(ci){,/**}" : pattern);
    },
  }],
})
