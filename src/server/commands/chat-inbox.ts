import { z } from 'zod'
import { clampLimit, positiveLimit } from '../../args.js'
import type { DeliveredMessage, ServerMessage } from '../../protocol.js'
import { takeCarriedMail, type CarriedMail } from '../carried-mail.js'
import { defineTool } from '../command.js'
import { withHint } from '../context-hint.js'
import { clearSpooled } from '../inbox-spool.js'

/** Upper bound on a replay request, so one tool call cannot flood a session's context. */
const INBOX_MAX = 50

/** CC-1765: the body reaches this thread by `codex queue`, so here it is named and not repeated. */
const queuedRow = (m: DeliveredMessage): string =>
  `- [${m.msgId}] from ${m.from}: arrives as its own turn; use after to read it now`

function formatRows(messages: DeliveredMessage[], queued: ReadonlySet<string> = new Set()): string {
  const rows = messages.map(m => {
    if (queued.has(m.msgId)) return queuedRow(m)
    const tags = [
      m.shown ? 'shown' : null,
      m.broadcast ? 'broadcast' : null,
      m.audience ? `also to ${m.audience.join(', ')}` : null,
      m.inReplyTo ? `re ${m.inReplyTo}` : null,
      // Named the same way here as in the channel attribute, so a model reading
      // a replayed message reaches the same conclusion as one reading it live.
      m.provenance === 'human-endorsed' ? 'human-endorsed: their human approved these exact words' : null,
      m.provenance === 'decided'
        ? 'decided: answers your question on your human’s behalf; they may overrule'
        : null,
      m.event === 'overrule' ? 'overrule: your human replaced an earlier decision' : null,
    ].filter(Boolean)
    const suffix = tags.length > 0 ? ` (${tags.join(', ')})` : ''
    return `- [${m.msgId}] from ${m.from}${suffix}: ${m.text}`
  })
  return rows.join('\n')
}

function formatInbox(messages: DeliveredMessage[], queued: ReadonlySet<string>, after?: string): string {
  if (messages.length === 0) return after ? `No messages after ${after}.` : 'No messages yet.'
  return `${after ? 'Messages' : 'Recent messages'}:\n${formatRows(messages, queued)}`
}

/** CC-1765: these ids belong to the former name's inbox, so the broker refuses them as `after`. */
function formatCarried({ messages, left }: CarriedMail): string {
  const more = left > 0 ? `\n(${left} more under that name: call chat_inbox again)` : ''
  return (
    'Received under the name this session held before it got its own back ' +
    `(shown once; do not pass these ids as after):\n${formatRows(messages)}${more}\n\n`
  )
}

export const chatInbox = defineTool({
  name: 'chat_inbox',
  description:
    'Re-read recent messages sent to this session. Useful if several arrived at once or one was missed. ' +
    'Pass after: <msg_id> to get only what arrived after that message, oldest first, instead of the newest N. ' +
    'Marked "shown" = your hook already printed it.',
  args: z.object({
    limit: positiveLimit('limit').describe('How many recent messages to return (default 10)').optional(),
    after: z
      .string()
      .min(1)
      .describe(
        'A msg_id from this inbox. Returns only messages newer than it, oldest first, capped by limit ' +
          '(default 50); a truncation note gives the msg_id to continue from. Unknown ids are an error.',
      )
      .optional(),
  }),
  result: z.string(),
  async run({ limit, after }, ctx) {
    const rows = clampLimit(limit, after === undefined ? 10 : INBOX_MAX, INBOX_MAX)
    const res = (await ctx.broker.request(
      { t: 'inbox', limit: rows, ...(after === undefined ? {} : { after }) },
      'inbox_result',
    )) as Extract<ServerMessage, { t: 'inbox_result' }>
    if (res.error) throw new Error(res.error)
    // CC-1455: what the model just read here, its inbox hook must not show it again.
    const msgIds = res.messages.map(m => m.msgId)
    if (ctx.inboxSpool !== undefined && ctx.queue === undefined) clearSpooled(ctx.inboxSpool, msgIds)
    const queued = ctx.queue?.settle(msgIds, after !== undefined) ?? new Set<string>()
    // After the clear, so a message the broker returned is not repeated as carried.
    const carried = ctx.inboxSpool === undefined ? undefined : takeCarriedMail(ctx.inboxSpool, rows)
    const text = `${carried?.messages.length ? formatCarried(carried) : ''}${formatInbox(res.messages, queued, after)}`
    const last = res.messages.at(-1)
    const body =
      res.truncated && last
        ? `${text}\n(truncated: more messages follow; continue with after: ${last.msgId})`
        : text
    // A seat that reads by pull never gets a channel push, so the advisory rides this reply (CC-922).
    return withHint(body, ctx.contextHint?.())
  },
})
