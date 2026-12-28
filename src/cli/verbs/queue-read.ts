import { z } from 'zod'
import type { ClosedItem, QueueItem, ServerMessage } from '../../protocol.js'
import { ago } from '../client.js'
import { defineVerb, Report, type VerbContext } from '../command.js'

type QueueResult = Extract<ServerMessage, { t: 'queue_result' }>

/**
 * CC-426: the decider reads the human queue here because `inbox --batch --answers`
 * dispatches approve and endorse. This path sends one `queue` frame and nothing
 * else, takes no answer input, and imports nothing from `src/inbox/`, so no flag
 * can turn it into a writer.
 */
async function readQueue(ctx: VerbContext, closed = false): Promise<QueueResult> {
  const frame = closed ? ({ t: 'queue', closed } as const) : ({ t: 'queue' } as const)
  return (await ctx.withBroker(b => b.request(frame, 'queue_result'))) as QueueResult
}

function describeItems(items: QueueItem[]): string[] {
  if (items.length === 0) return ['Nothing waiting.']
  return items.flatMap(item => [
    `${item.kind} ${item.msgId}  ${item.from}  ${ago(item.at)}`,
    `      ${item.text}`,
  ])
}

function describeClosed(items: ClosedItem[]): string[] {
  if (items.length === 0) return ['Nothing closed as stale-asker.']
  return items.flatMap(item => [
    `${item.msgId}  ${item.from} (${item.reason})  closed ${ago(item.closedAt)}`,
    `      ${item.text}`,
  ])
}

async function closedLog(ctx: VerbContext, json: boolean | undefined): Promise<Report> {
  const { closed } = await readQueue(ctx, true)
  // An older broker ignores the flag and answers with the open queue alone.
  if (closed === undefined)
    return { ok: false, lines: [], errors: ['broker too old for --closed; it needs a restart'] }
  return { ok: true, lines: json ? [JSON.stringify({ items: closed })] : describeClosed(closed) }
}

export const queueReadVerb = defineVerb({
  name: 'human.queue',
  description: 'read the human queue; read-only, it cannot answer, approve or endorse',
  args: z
    .object({
      questions: z.boolean().optional(),
      closed: z.boolean().optional(),
      json: z.boolean().optional(),
    })
    .strict(),
  result: Report,
  cli: {
    options: {
      questions: { long: '--questions', description: 'only open questions' },
      closed: { long: '--closed', description: 'questions closed as stale-asker, for `reopen`' },
      json: { long: '--json', description: 'print one JSON object: { items }' },
    },
  },
  async run({ questions, closed, json }, ctx) {
    if (closed) return closedLog(ctx, json)
    const { items } = await readQueue(ctx)
    const shown = questions ? items.filter(item => item.kind === 'question') : items
    return { ok: true, lines: json ? [JSON.stringify({ items: shown })] : describeItems(shown) }
  },
})
