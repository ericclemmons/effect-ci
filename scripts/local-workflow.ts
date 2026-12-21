// Start a Workflow instance on a running `cf dev` server and wait for it to finish.
// `cf workflows … --local` starts its own isolated runtime, which cannot see the
// dev server's Workflows, so this talks to the dev server's local API instead.
//
//   node scripts/local-workflow.ts <workflow> <instance-id> '<params json>' [origin]
//
// Prints the instance description (status, params, output, steps) as JSON.
// Exits 0 when the instance completes, 1 when it errors, terminates or times out.
const [workflow, id, params = "{}", origin = "http://localhost:8787"] = process.argv.slice(2)
if (!workflow || !id) {
  console.error("usage: node scripts/local-workflow.ts <workflow> <instance-id> '<params json>' [origin]")
  process.exit(2)
}

const instances = `${origin}/cdn-cgi/local/explorer/api/workflows/${encodeURIComponent(workflow)}/instances`
const api = async (url: string, init?: RequestInit) => {
  const response = await fetch(url, init)
  const body = await response.json() as { success: boolean; errors?: unknown; result?: any }
  if (!body.success) throw new Error(`${init?.method ?? "GET"} ${url}: ${JSON.stringify(body.errors)}`)
  return body.result
}

await api(instances, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ id, params: JSON.parse(params) }),
})

const deadline = Date.now() + Number(process.env.LOCAL_WORKFLOW_TIMEOUT_SECONDS ?? 360) * 1000
while (Date.now() < deadline) {
  const description = await api(`${instances}/${encodeURIComponent(id)}`)
  if (["complete", "errored", "terminated"].includes(description.status)) {
    console.log(JSON.stringify(description))
    process.exit(description.status === "complete" ? 0 : 1)
  }
  await new Promise(resolve => setTimeout(resolve, 2000))
}
console.error(`Workflow ${workflow} instance ${id} did not finish before the timeout`)
process.exit(1)
