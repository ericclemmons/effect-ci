import { defineConfig } from "vitest/config"

// Oracle files only. The package's own tests stay on `node --test`.
export default defineConfig({
  test: { include: ["src/**/*.oracle.ts"], setupFiles: ["../../scripts/oracle-shard.ts"] },
})
