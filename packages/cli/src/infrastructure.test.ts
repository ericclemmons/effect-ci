import assert from "node:assert/strict"
import test from "node:test"
import { setupText } from "./infrastructure.ts"

test("setup names the host, its URL and the next commands", () => {
  assert.equal(setupText({ host: "effect-ci", url: "https://effect-ci.example.workers.dev", credentialsFile: "/home/me/.config/effect-ci/effect-ci.env" }), [
    "Effect CI host effect-ci is deployed at https://effect-ci.example.workers.dev",
    "Agent token: /home/me/.config/effect-ci/effect-ci.env",
    "",
    "Next:",
    "  effect-ci login https://effect-ci.example.workers.dev",
    "  git push https://effect-ci.example.workers.dev/git/<repo>.git main    # or: effect-ci push",
  ].join("\n"))
})

test("setup --plan lists only planned changes", () => {
  assert.equal(setupText({ plan: [{ action: "noop", resource: "Access" }, { action: "update", resource: "Host" }] }),
    "Planned changes:\n  update Host\n  (1 unchanged)")
  assert.equal(setupText({ plan: [{ action: "noop", resource: "Access" }] }), "No changes.")
})
