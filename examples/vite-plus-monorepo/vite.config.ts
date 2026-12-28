import { defineConfig } from "vite-plus"

// Vite+ caches each package's scripts: no list of inputs or outputs.
export default defineConfig({ run: { cache: { scripts: true } } })
