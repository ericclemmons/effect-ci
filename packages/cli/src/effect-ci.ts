#!/usr/bin/env node

// Node.js links every static import before any code runs, and the CLI's imports need
// Node.js 22.15 (node:module registerHooks). So the version check is this file's only static
// import, and the CLI loads after it: an older Node.js gets one line saying what it needs.
import "./node-version.ts"
await import("./main.ts")
