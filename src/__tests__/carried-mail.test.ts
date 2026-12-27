import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { carrySpooledMail } from '../server/carried-mail.js'
import { chatInbox } from '../server/commands/chat-inbox.js'
import { spoolRecord } from '../server/inbox-spool.js'

/** CC-1765: what a session received under a name it gave up. Every name and id is synthetic. */

let dir: string

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-carried-'))
})

afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

const spool = (msgId: string): boolean =>
  spoolRecord(dir, {
    kind: 'message',
    msgId,
    meta: { from: 'peer', msg_id: msgId, in_reply_to: 'msg-0' },
    text: `body ${msgId}`,
  })

const left = (): number => fs.readdirSync(dir).filter(name => name.endsWith('.json')).length

const read = async (args: Record<string, unknown> = {}, returned: string[] = []): Promise<string> => {
  const messages = returned.map(msgId => ({ msgId, from: 'peer', text: `body ${msgId}`, at: 1 }))
  const broker = { request: async () => ({ t: 'inbox_result', messages }) }
  return (await chatInbox.run(
    chatInbox.args.parse(args) as never,
    { broker, inboxSpool: dir } as never,
  )) as string
}

describe('chat_inbox after a session gave up a name', () => {
  it('returns the carried mail once, with who sent it and what it answers', async () => {
    spool('msg-1')
    carrySpooledMail(dir)

    expect(await read()).toContain('- [msg-1] from peer (re msg-0): body msg-1')
    expect(await read()).toBe('No messages yet.')
  })

  it('leaves what arrived under the new name to the broker', async () => {
    // Catches: returning every spooled record, which hides what a truncated inbox still holds.
    carrySpooledMail(dir)
    spool('msg-2')

    expect(await read()).toBe('No messages yet.')
    expect(left()).toBe(1)
  })

  it('keeps what exceeds the limit for the next call, and says so', async () => {
    for (const id of ['msg-1', 'msg-2', 'msg-3']) spool(id)
    carrySpooledMail(dir)

    const first = await read({ limit: 2 })

    expect(first).toContain('body msg-2')
    expect(first).not.toContain('body msg-3')
    expect(first).toContain('1 more under that name')
    expect(await read({ limit: 2 })).toContain('body msg-3')
    expect(left()).toBe(0)
  })

  it('shows a message the broker also returned only once', async () => {
    spool('msg-1')
    carrySpooledMail(dir)

    expect((await read({}, ['msg-1'])).match(/body msg-1/g)).toHaveLength(1)
  })
})
