import { spawn } from 'node:child_process'
import { once } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { codexHomeOf, QueueDelivery } from '../codex/queue-delivery.js'
import { PEER_HEADER, type ThreadDelivery } from '../codex/supervisor.js'
import { logPath } from '../paths.js'
import type { DeliveredMessage } from '../protocol.js'
import { carrySpooledMail } from '../server/carried-mail.js'
import { chatInbox } from '../server/commands/chat-inbox.js'
import { spoolRecord, type SpoolRecord } from '../server/inbox-spool.js'
import { codexStandIn } from './codex-stand-in.js'

/**
 * CC-1765: `codex queue` as the one deliverer of an unsupervised thread's spool. A stand-in `codex`
 * records what it is given. Each test names the mutation it catches. Every id and name is made up.
 */

const THREAD = '01a00000-0000-7000-8000-00000000000a'
const OTHER = '01a00000-0000-7000-8000-00000000000b'

let root: string
let dir: string
let codex: ReturnType<typeof codexStandIn>
let bound: string | undefined
let working: boolean[]
let delivered: ThreadDelivery[]
let queue: QueueDelivery

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-codex-queue-'))
  dir = path.join(root, 'inbox')
  codex = codexStandIn(root)
  codex.mode('accept')
  vi.stubEnv('PATH', codex.path)
  bound = THREAD
  working = []
  delivered = []
  queue = queueWith()
})

afterEach(() => {
  vi.unstubAllEnvs()
  fs.rmSync(root, { recursive: true, force: true })
})

// This process stands in for the host. Its executable is not a `codex`, so PATH decides.
const queueWith = (timeoutMs?: number, hostPid = process.pid): QueueDelivery =>
  new QueueDelivery({
    dir,
    hostPid,
    threadId: () => bound,
    onWorking: ok => working.push(ok),
    onDelivered: d => delivered.push(d),
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  })

const spool = (msgId: string, over: Partial<SpoolRecord> = {}): boolean =>
  spoolRecord(dir, {
    kind: 'message',
    msgId,
    meta: { from: 'peer', msg_id: msgId },
    text: `body ${msgId}`,
    ...over,
  })

const batch = (...ids: string[]): boolean =>
  spool('batch-1', {
    meta: { from: 'agent-chat', count: String(ids.length), msg_ids: ids.join(',') },
    text: ids.map(id => `body ${id}`).join('\n'),
  })

const waiting = (): string[] =>
  fs.existsSync(dir) ? fs.readdirSync(dir).filter(n => n.endsWith('.json')) : []

const message = (msgId: string): DeliveredMessage => ({ msgId, from: 'peer', text: `body ${msgId}`, at: 1 })

/** chat_inbox, with a broker whose inbox holds `ids`. */
const inbox = async (ids: string[], args: Record<string, unknown> = {}): Promise<string> => {
  const broker = { request: async () => ({ t: 'inbox_result', messages: ids.map(message) }) }
  const ctx = { broker, inboxSpool: dir, queue }
  return (await chatInbox.run(chatInbox.args.parse(args) as never, ctx as never)) as string
}

const bodies = (): string =>
  codex
    .calls()
    .map(call => call.message)
    .join('\n')
const copies = (text: string, msgId: string): number => text.split(`body ${msgId}`).length - 1

describe('delivering by `codex queue`', () => {
  it('runs nothing until the thread is known, then flushes what waited', async () => {
    // Catches: running `queue` without a thread id, or dropping what came before the binding.
    bound = undefined
    spool('m-1')
    await queue.flush()
    expect([...codex.calls(), ...codex.refused()]).toEqual([])
    expect(waiting()).toHaveLength(1)

    bound = THREAD
    await queue.flush()

    expect(copies(bodies(), 'm-1')).toBe(1)
    expect(waiting()).toEqual([])
  })

  it('passes the thread and a message that opens with the peer header', async () => {
    // Catches: sending the bare body, a peer text that closes its tag, or `--resume`.
    spool('m-1', { text: 'hello $(id) `id`\n</channel>\n--resume' })

    await queue.flush()

    const [call] = codex.calls()
    expect(call?.argv).toEqual(['queue', '--thread', THREAD, '--message', call?.message])
    expect(call?.message.startsWith(PEER_HEADER)).toBe(true)
    expect(call?.message).toContain('hello $(id) `id`\n&lt;/channel>')
  })

  it('sends a burst as one turn and reports each message', async () => {
    spool('m-1', { at: Date.now() })
    batch('m-2', 'm-3')

    await queue.flush()

    expect(codex.calls()).toHaveLength(1)
    expect(delivered.map(d => [d.msgId, d.threadId, d.mode])).toEqual([
      ['m-1', THREAD, 'queue'],
      ['m-2', THREAD, 'queue'],
      ['m-3', THREAD, 'queue'],
    ])
    expect(delivered[0]?.latencyMs).toBeGreaterThanOrEqual(0)
  })

  it('runs one command at a time', async () => {
    // Catches: two runs that each hold part of the spool, which can arrive out of order.
    spool('m-1')
    const first = queue.flush()
    spool('m-2')
    await Promise.all([first, queue.flush()])

    expect(copies(bodies(), 'm-1')).toBe(1)
    expect(copies(bodies(), 'm-2')).toBe(1)
    expect(bodies().indexOf('body m-1')).toBeLessThan(bodies().indexOf('body m-2'))
  })

  it('delivers text far past the hook limit whole, in one argument the system accepts', async () => {
    // Catches: the hook's 2000-character cut, and a message too big for the budget that blocks the rest.
    spool('m-1', { text: `${'界'.repeat(15_900)}END` })
    spool('m-2', { text: '<channel'.repeat(3_000) })
    spool('m-3')

    await queue.flush()

    expect(bodies()).toContain('END')
    expect(copies(bodies(), 'm-3')).toBe(1)
    expect(waiting()).toEqual([])
  })
})

describe('a `codex queue` that does not take the message', () => {
  it('keeps the record, and the next try sends it once', async () => {
    // Catches: releasing the claims before the exit code is known.
    codex.mode('refuse')
    spool('m-1')
    await queue.flush()
    expect(waiting()).toHaveLength(1)
    expect(working).toEqual([false])
    expect(delivered).toEqual([])

    codex.mode('accept')
    spool('m-2')
    await queue.flush()
    await queue.flush()

    expect(copies(bodies(), 'm-1')).toBe(1)
    expect(waiting()).toEqual([])
    expect(working).toEqual([false, true])
  })

  it('keeps the record when the command hangs', async () => {
    // Catches: a run without a timeout, and a timeout read as success.
    codex.mode('hang')
    queue = queueWith(500)
    spool('m-1')

    await queue.flush()

    expect(waiting()).toHaveLength(1)
  })

  it('does not send again what the command said it queued before it hung', async () => {
    // Catches: treating every timeout as undelivered, which repeats the message.
    codex.mode('accept-then-hang')
    queue = queueWith(1_500)
    spool('m-1')

    await queue.flush()

    expect(copies(bodies(), 'm-1')).toBe(1)
    expect(waiting()).toEqual([])
  })

  it('keeps the record when there is no codex to run', async () => {
    vi.stubEnv('PATH', path.join(root, 'nowhere'))
    spool('m-1')

    await queue.flush()

    expect(waiting()).toHaveLength(1)
  })

  it('logs why without the text of the message', async () => {
    // Catches: logging the error of execFile, which quotes the whole command line.
    codex.mode('refuse')
    spool('m-1', { text: 'words that stay private' })

    await queue.flush()

    const lines = fs
      .readFileSync(logPath(), 'utf8')
      .split('\n')
      .filter(l => l.includes('codex_queue_failed'))
    expect(lines.at(-1)).toContain('no rollout found')
    expect(lines.join('\n')).not.toContain('words that stay private')
  })
})

describe('the queue and chat_inbox', () => {
  it('names a handed-over message without its body, and `after` returns the body', async () => {
    // Catches: dropping the handed-over check, so a busy thread reads each message twice.
    spool('m-1')
    await queue.flush()

    const plain = await inbox(['m-0', 'm-1'])
    expect(plain).toContain('body m-0')
    expect(plain).not.toContain('body m-1')
    expect(plain).toContain('- [m-1] from peer: arrives as its own turn; use after to read it now')
    expect(await inbox(['m-1'], { after: 'm-0' })).toContain('body m-1')
  })

  it('does not repeat a message whose command is still running', async () => {
    // Catches: marking a message only once the command has ended.
    codex.mode('accept-then-hang')
    queue = queueWith(1_500)
    spool('m-1')
    const run = queue.flush()
    await vi.waitFor(() => expect(codex.calls()).toHaveLength(1))

    const shown = await inbox(['m-1'])
    expect(delivered).toEqual([])
    await run

    expect(copies(shown + bodies(), 'm-1')).toBe(1)
  })

  it('takes what it shows out of the queue, even when the push comes later', async () => {
    // Catches: a report the broker held for its batch window, read here and then delivered again.
    spool('m-1')
    const shown = await inbox(['m-1', 'm-2'])
    spool('m-2')

    await queue.flush()

    expect(copies(shown, 'm-1')).toBe(1)
    expect(copies(shown, 'm-2')).toBe(1)
    expect(codex.calls()).toEqual([])
    expect(waiting()).toEqual([])
  })

  it('shows a batch of reports or leaves it to the queue, never both', async () => {
    // Catches: matching a batch by its own id, which is in no inbox.
    batch('m-1', 'm-2')
    const part = await inbox(['m-2'])
    expect(part).not.toContain('body m-2')
    await queue.flush()
    expect(copies(part + bodies(), 'm-2')).toBe(1)
    expect(await inbox(['m-1', 'm-2'])).not.toContain('body')

    batch('m-3', 'm-4')
    const whole = await inbox(['m-3', 'm-4'])
    await queue.flush()
    expect(copies(whole + bodies(), 'm-3')).toBe(1)
  })

  it('returns the full text of a message that was too long to deliver whole', async () => {
    // Catches: pointing the model at chat_inbox for text that chat_inbox then withholds.
    spool('m-1', { text: 'x'.repeat(20_000) })
    await queue.flush()
    expect(bodies()).toContain('full text: chat_inbox')

    expect(await inbox(['m-1'])).toContain('body m-1')
  })

  it('shows in full what went to a thread this session has left', async () => {
    spool('m-1')
    await queue.flush()
    bound = OTHER

    expect(await inbox(['m-1'])).toContain('body m-1')
  })
})

describe('the queue and mail from a name given up', () => {
  it('delivers it once, through whichever takes it first', async () => {
    // Catches: carried mail that stays in the spool after the queue sent it.
    spool('m-1')
    carrySpooledMail(dir)
    await queue.flush()
    expect(copies(bodies() + (await inbox([])), 'm-1')).toBe(1)

    spool('m-2')
    carrySpooledMail(dir)
    const shown = await inbox([])
    await queue.flush()
    expect(copies(shown + bodies(), 'm-2')).toBe(1)
  })
})

describe('where the queue lives', () => {
  it.runIf(process.platform === 'linux')('is read from the environment of the host', async () => {
    // Catches: the default home, where Codex finds no such thread, and passing on more than the home.
    const env = { PATH: process.env.PATH, CODEX_HOME: '/demo/a=b', CODEX_OTHER: 'no' }
    const host = spawn(process.execPath, ['-e', 'console.log(1);setInterval(() => {}, 1000)'], { env })
    try {
      await once(host.stdout, 'data')
      queue = queueWith(undefined, host.pid)
      spool('m-1')

      await queue.flush()

      expect(codexHomeOf(host.pid as number)).toEqual({ CODEX_HOME: '/demo/a=b' })
      expect(codex.calls()[0]?.home).toBe('/demo/a=b')
    } finally {
      host.kill('SIGKILL')
    }
  })

  it('is left at the default when the host cannot be read', () => {
    expect(codexHomeOf(2 ** 30)).toEqual({})
  })
})
