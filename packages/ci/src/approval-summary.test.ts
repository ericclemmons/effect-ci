import assert from "node:assert/strict"
import test from "node:test"
import * as SlackCard from "./slack-card.ts"

test("a Slack approval card with no summary shows the title alone", () => {
  const [section] = SlackCard.approvalBlocks({ title: "Ship it?" }, [])
  assert.deepEqual(section, { type: "section", text: { type: "plain_text", text: "Ship it?" } })
  const [withSummary] = SlackCard.approvalBlocks({ title: "Ship it?", summary: "Deploys dist/." }, [])
  assert.equal((withSummary as { text: { text: string } }).text.text, "Ship it?\nDeploys dist/.")
})
