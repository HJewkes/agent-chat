import { z } from 'zod'
import type { ServerMessage } from '../../protocol.js'
import { defineVerb, Report } from '../command.js'
import { serviceRequest } from './ask.js'

export const reopenVerb = defineVerb({
  name: 'human.reopen',
  description: 'put a question closed as stale-asker back in the queue; `queue --closed` lists them',
  args: z.object({ id: z.string() }),
  result: Report,
  cli: { positional: ['id'] },
  async run({ id }, ctx) {
    const res = (await serviceRequest(ctx, { t: 'reopen', msgId: id }, 'answer_result')) as Extract<
      ServerMessage,
      { t: 'answer_result' }
    >
    if (!res.ok) return { ok: false, lines: [], errors: [res.reason ?? 'refused'] }
    return { ok: true, lines: [`Reopened ${id}.`] }
  },
})
