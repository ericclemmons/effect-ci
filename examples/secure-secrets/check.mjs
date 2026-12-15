if (process.argv.includes("--absent")) {
  if ("DEMO_KEY" in process.env) throw Error("Unexpected DEMO_KEY")
  console.log("DEMO_KEY absent")
} else {
  if (!process.env.DEMO_KEY) throw Error("Missing DEMO_KEY")
  console.log("DEMO_KEY present")
  // Exercise output redaction with the public fixture only. Never print a user-supplied key.
  if (process.env.DEMO_KEY === "demo-only") console.log("Fixture: demo-only")
}
