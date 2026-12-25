const { run, checks } = JSON.parse(process.env.EFFECT_CI_FAILURE)

const prompt = [
  `These checks failed. Fix them with a new commit on main.`,
  ...checks.map(({ check, lines }) => `${check}:\n${lines.join("\n")}`),
  `The whole run: ${run}`,
].join("\n\n")

const response = await fetch(process.env.AGENT_URL, { method: "POST", body: prompt })
if (!response.ok) throw new Error(`The agent answered ${response.status}`)

console.log("asked the agent")
