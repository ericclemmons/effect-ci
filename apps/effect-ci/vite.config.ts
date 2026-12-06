import { cloudflare } from "@cloudflare/vite-plugin"
import { defineConfig } from "vite"
import { hostProfile } from "./host-profile.ts"
import { buildWorkspaceBase, prepareStandaloneRuntime } from "./standalone-runtime.ts"

// configResolved runs once per Vite environment; package and build once per process.
let prepared = false

export default defineConfig({
  plugins: [{
    name: "effect-ci-standalone-runtime",
    configResolved(config) {
      if (prepared) return
      prepared = true
      prepareStandaloneRuntime()
      // The workspace Dockerfile extends this base, like a sandbox base image.
      // A prebuilt image reference (EFFECT_CI_WORKSPACE_IMAGE) needs neither.
      const profile = hostProfile(process.env)
      if (config.command === "build" && profile.profile === "standalone" && !profile.image) buildWorkspaceBase()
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
