if (process.argv.includes("--absent")) {
  if ("DEMO_KEY" in process.env) throw Error("Unexpected DEMO_KEY")
  console.log("DEMO_KEY absent")
} else {
  if (!process.env.DEMO_KEY) throw Error("Missing DEMO_KEY")
  console.log("DEMO_KEY present")
}
