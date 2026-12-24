import type { RuntimeEvent } from "@effect-ci/ci"
import type { SlackBlock } from "./run-card.ts"

export interface NotificationChannels {
  readonly DISCORD_WEBHOOK_URL?: string
  readonly SLACK_WEBHOOK_URL?: string
  readonly SLACK_BOT_TOKEN?: string
  readonly SLACK_CHANNEL_ID?: string
}

export const hasNotificationChannels = (channels: NotificationChannels): boolean =>
  Boolean(channels.DISCORD_WEBHOOK_URL || channels.SLACK_WEBHOOK_URL ||
    (channels.SLACK_BOT_TOKEN && channels.SLACK_CHANNEL_ID))

export interface NotificationResult {
  readonly delivered: number
  readonly failed: number
  readonly slackMessageTs?: string
  /** Its channel's id, which a change of the message needs: Slack takes a name only for a new one. */
  readonly slackChannel?: string
  /** Slack's own code for a refusal, such as `not_in_channel`. */
  readonly slackError?: string
  readonly discordMessageId?: string
  /** Host-only bounded metadata, never upstream error text. */
  readonly slackFailure?: "invalid_blocks" | "rejected" | "http" | "transport" | "invalid-ack"
  readonly slackImageValidationRetries?: number
  /** Slack was asked too often and surely took nothing: the same may be sent again. */
  readonly slackThrottled?: true
}

/** Read-only, optional navigation. Never construct workspace/thread permalinks. */
export async function slackPermalink(token: string, channel: string, ts: string, transport: typeof fetch = fetch): Promise<string | null> {
  if (!/^[CG][A-Z0-9]+$/.test(channel) || !/^\d+\.\d+$/.test(ts)) return null
  try {
    const url = new URL("https://slack.com/api/chat.getPermalink")
    url.searchParams.set("channel", channel); url.searchParams.set("message_ts", ts)
    const response = await transport(url.href, { headers: { authorization: `Bearer ${token}` }, redirect: "manual", signal: AbortSignal.timeout(5000) })
    if (!response.ok || !response.body) return null
    const reader = response.body.getReader(), chunks: Uint8Array[] = []
    let size = 0
    try {
      for (;;) {
        const part = await reader.read()
        if (part.done) break
        size += part.value.byteLength
        if (size > 8192) { await reader.cancel(); return null }
        chunks.push(part.value)
      }
    } finally { reader.releaseLock() }
    const bytes = new Uint8Array(size)
    let offset = 0
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength }
    const body = JSON.parse(new TextDecoder().decode(bytes))
    if (body.ok !== true || body.channel !== channel || typeof body.permalink !== "string" || body.permalink.length > 2048) return null
    const link = new URL(body.permalink)
    if (link.protocol !== "https:" || !/^[a-z0-9-]+\.slack\.com$/.test(link.hostname) || link.username || link.password || link.port ||
        link.pathname !== `/archives/${channel}/p${ts.replace(".", "")}`) return null
    return link.href
  } catch { return null }
}

/** Deliberately excludes command output, payloads, credentials, and error bodies. */
export const notificationText = (event: RuntimeEvent): string | undefined => {
  switch (event.type) {
    case "workflow.started":
      return `CI ${event.workflowId}: started`
    case "workflow.completed":
      return `CI ${event.workflowId}: ${event.conclusion}`
    case "step.status":
      if (event.status === "planned" || event.status === "queued") return undefined

      return `CI ${event.workflowId}: ${event.stepId} — ${event.status}${event.optional ? " (optional)" : ""}`
    case "approval.resolved":
      return `CI ${event.workflowId}: ${event.stepId} — ${event.decision}`
    case "approval.requested":
      return `CI ${event.workflowId}: ${event.stepId} — waiting for approval`
    default:
      return undefined
  }
}

/** Webhook URLs are Worker secrets, never workflow parameters or container input. */
export const sendNotification = async (
  channels: NotificationChannels,
  text: string,
  transport: typeof fetch = fetch,
  slackMessageTs?: string,
  blocks?: ReadonlyArray<SlackBlock>,
  discordMessageId?: string,
  options: { readonly privateImageValidation?: boolean; readonly wait?: (milliseconds: number) => Promise<void>; readonly slackThreadTs?: string
    /** Slack kept refusing the message before: this one doesn't wait for it. */
    readonly once?: boolean } = {},
): Promise<NotificationResult> => {
  const slackBot = Boolean(channels.SLACK_BOT_TOKEN && channels.SLACK_CHANNEL_ID)
  const endpoints = [
    { provider: "discord", url: channels.DISCORD_WEBHOOK_URL },
    { provider: "slack", url: slackBot ? undefined : channels.SLACK_WEBHOOK_URL },
    { provider: "slack-bot", url: slackBot
      ? `https://slack.com/api/${slackMessageTs ? "chat.update" : "chat.postMessage"}`
      : undefined },
  ] as const
  let messageTs: string | undefined
  let messageChannel: string | undefined
  let slackError: string | undefined
  let messageId: string | undefined
  let slackFailure: NotificationResult["slackFailure"]
  let imageRetries = 0
  let throttled = false
  const results = await Promise.all(endpoints.filter((entry) => entry.url).map(async (entry) => {
    try {
      const url = new URL(entry.url!)
      if (url.protocol !== "https:") throw new Error("HTTPS required")
      if (entry.provider === "discord") {
        if (discordMessageId) url.pathname = `${url.pathname.replace(/\/$/, "")}/messages/${encodeURIComponent(discordMessageId)}`
        else url.searchParams.set("wait", "true")
      }

      const request = {
        method: entry.provider === "discord" && discordMessageId ? "PATCH" : "POST",
        headers: {
          "content-type": "application/json",
          ...(entry.provider === "slack-bot"
            ? { authorization: `Bearer ${channels.SLACK_BOT_TOKEN}` }
            : {}),
        },
        body: JSON.stringify(entry.provider === "discord"
          ? { content: text.slice(0, 2000), allowed_mentions: { parse: [] } }
          : {
            ...(entry.provider === "slack-bot" ? {
              channel: channels.SLACK_CHANNEL_ID,
              ...(slackMessageTs ? { ts: slackMessageTs } : {}),
              ...(!slackMessageTs && options.slackThreadTs ? { thread_ts: options.slackThreadTs, reply_broadcast: false } : {}),
              text: text.slice(0, 3000),
              parse: "none",
              unfurl_links: false,
              unfurl_media: false,
            } : {}),
            blocks: blocks ?? [{ type: "section", text: { type: "plain_text", text: text.slice(0, 3000) } }],
          }),
      }
      // Only definite invalid_blocks rejection of a known message's private
      // image frame permits retry. The serialized body stays byte-identical.
      // Never retry a root post, HTTP/network error, lost ACK or other API error,
      // except "too many requests", which Slack surely did not take.
      const imageUpdate = options.privateImageValidation && entry.provider === "slack-bot" && Boolean(slackMessageTs) &&
        blocks?.some(block => block.type === "image" && block.slack_file)
      let response: Response
      let slackBody: { ok?: boolean; ts?: string; channel?: string; error?: string } | undefined
      for (let attempt = 0; ; attempt++) {
        throttled = false
        response = await transport(url, { ...request, signal: AbortSignal.timeout(10_000) })
        if (entry.provider !== "slack-bot") break
        // Asked too often, Slack took nothing: the same is sent again, soon and at most twice.
        const seconds = Number(response.headers.get("retry-after") ?? 1)
        throttled = response.status === 429
        if (throttled && !options.once && seconds <= 5 && attempt < 2) {
          await response.body?.cancel()
          await (options.wait ?? (ms => new Promise(resolve => setTimeout(resolve, ms))))(seconds * 1000)
          continue
        }
        if (!response.ok) { await response.body?.cancel(); slackFailure = "http"; return false }
        slackBody = await response.json()
        if (slackBody?.ok === false && slackBody.error === "invalid_blocks" && imageUpdate && attempt < 3) {
          imageRetries++
          await (options.wait ?? (ms => new Promise(resolve => setTimeout(resolve, ms))))(500 * 2 ** attempt)
          continue
        }
        break
      }
      if (entry.provider === "slack-bot") {
        if (slackBody?.ok !== true || typeof slackBody.ts !== "string") {
          slackFailure = slackBody?.ok === false ? slackBody.error === "invalid_blocks" ? "invalid_blocks" : "rejected" : "invalid-ack"
          if (typeof slackBody?.error === "string" && /^[a-z_]{1,60}$/.test(slackBody.error)) slackError = slackBody.error
          return false
        }
        messageTs = slackBody.ts
        if (typeof slackBody.channel === "string") messageChannel = slackBody.channel

        return true
      }
      if (entry.provider === "discord" && response.ok && response.status !== 204) {
        const body = await response.json() as { id?: string }
        if (typeof body.id !== "string") return false
        messageId = body.id

        return true
      }
      await response.body?.cancel()

      return response.ok
    } catch {
      // Do not log transport errors: they may contain the secret webhook URL.
      if (entry.provider === "slack-bot") slackFailure = "transport"
      return false
    }
  }))

  return {
    delivered: results.filter(Boolean).length,
    failed: results.filter((ok) => !ok).length,
    ...(messageTs ? { slackMessageTs: messageTs } : {}),
    ...(messageChannel ? { slackChannel: messageChannel } : {}),
    ...(slackError ? { slackError } : {}),
    ...(messageId ? { discordMessageId: messageId } : {}),
    ...(options.privateImageValidation && slackFailure ? { slackFailure } : {}),
    ...(throttled ? { slackThrottled: true as const } : {}),
    ...(imageRetries ? { slackImageValidationRetries: imageRetries } : {}),
  }
}
