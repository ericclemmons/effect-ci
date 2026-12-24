// One Slack message for a question a run asks: its button opens the run's page, where a person answers. The same message
// then says who answered, wherever the answer came from. Slack itself answers nothing here.
import * as SlackCard from "@effect-ci/ci/slack-card"
import { sendNotification } from "./notifications.ts"

export interface ApprovalMessage {
  readonly title: string
  readonly summary: string
  /** `shop · main · 0ef2dfd`. */
  readonly from: string
  /** The run's page. */
  readonly url?: string | undefined
  /** What became of it. The button goes. */
  readonly ended?: string
}

/** Plain text throughout: a repository wrote it, and `<!channel>` in it calls nobody. */
export const approvalMessage = ({ title, summary, from, url, ended }: ApprovalMessage): { readonly text: string; readonly blocks: ReadonlyArray<SlackCard.SlackBlock> } => {
  const plain = (text: string) => ({ type: "plain_text", text, emoji: false }), page = SlackCard.safeUrl(url)
  return { text: SlackCard.escape(`${ended ? `${ended}: ` : ""}${title} (${from})`), blocks: [
    { type: "header", text: plain(title.slice(0, 150)) },
    ...(summary.trim() ? [{ type: "section", text: plain(summary.slice(0, 2900)) }] : []),
    ...(ended ? [{ type: "section", text: plain(ended) }] : page ? [{ type: "actions", elements: [{ type: "button", text: plain("Review"), url: page, action_id: "review" }] }] : []),
    { type: "context", elements: [plain(from.slice(0, 300))] },
  ] }
}

export interface SentMessage { readonly ts?: string; readonly channel?: string; /** For whoever follows the run: why nothing was posted. */ readonly stdout?: string }

/** Posts the question, or with `sent` changes that message. It never fails a run. */
export const sendApprovalMessage = async (token: string | undefined, channel: string, message: ApprovalMessage, sent?: SentMessage): Promise<SentMessage> => {
  if (!token) return { stdout: "This host has no Slack token, so nothing was posted. Set it: ci secrets set SLACK_BOT_TOKEN --host slack.com" }
  const { text, blocks } = approvalMessage(message)
  const { slackMessageTs: ts, slackChannel = channel, slackError } = await sendNotification({ SLACK_BOT_TOKEN: token, SLACK_CHANNEL_ID: sent?.channel ?? channel }, text, fetch, sent?.ts, blocks)
  return ts ? { ts, channel: slackChannel } : { stdout: `Slack took no message for ${channel}${slackError ? `: ${slackError}` : ""}` }
}
