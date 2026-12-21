// The supersede tests, push-driven: no head polls, heartbeats or waiting-run polls (branch-supersede.test.ts).
process.env.EFFECT_CI_SUPERSEDE_EVENTS = "1"
await import("./branch-supersede.test.ts")
