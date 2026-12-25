const { commit, failed, run } = JSON.parse(process.env.EFFECT_CI_EVENT_PAYLOAD)

const prompt = [
  `main is red at ${commit}, which has landed. Fix it with a new commit and push that to main.`,
  ...failed.map(({ check, error }) => `${check}: ${error}`),
  `Everything about the run: ci profile ${run} --format=json`,
].join("\n")

const response = await fetch(process.env.AGENT_URL, { method: "POST", body: prompt })
if (!response.ok) throw new Error(`The agent answered ${response.status}`)

console.log(prompt)
