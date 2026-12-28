import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { codexInboxHookOutput } from '../cli/verbs/inbox-hook.js'
import { BrokerClient } from '../client/broker-client.js'
import { PEER_HEADER } from '../codex/supervisor.js'
import type { ServerMessage } from '../protocol.js'
import { CODEX_KEEP_ENV } from '../server/inbox-spool.js'
import { reapBroker } from './broker-harness.js'
import { codexStandIn } from './codex-stand-in.js'

/**
 * CC-1765: several Codex threads on one Codex process, each with its own agent-chat MCP server.
 * This test process stands in for that Codex, so every server it starts shares one host pid. Runs the
 * built server against a scratch broker. Each test names the mutation it catches; every id is made up.
 */

const CLI = path.resolve(import.meta.dirname, '../../dist/cli.js')
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-codex-thread-'))
// Not os.tmpdir(): a spawned agent's lies under .cache, where no name is derived (CC-1678).
const WORK = fs.realpathSync(fs.mkdtempSync('/tmp/ac-codex-work-'))
// Every server finds this on PATH, so no test reaches a real Codex.
const codex = codexStandIn(WORK)
const threadId = (n: number): string => `01a00000-0000-7000-8000-00000000000${n}`

interface CodexThread {
  pid: number
  /** `session` is the root thread's id; a main thread's own by default, as Codex sends it. */
  call: (tool: string, args?: Record<string, unknown>, thread?: string, session?: string) => Promise<string>
  close: () => Promise<void>
}

let broker: BrokerClient
const running: CodexThread[] = []

async function startServer(env: Record<string, string> = {}): Promise<CodexThread> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [CLI, 'mcp'],
    cwd: WORK,
    env: { ...(process.env as Record<string, string>), PATH: codex.path, AGENT_CHAT_HOST: 'codex', ...env },
  })
  const client = new Client({ name: 'codex-stand-in', version: '0.0.0' })
  await client.connect(transport)
  const pid = transport.pid as number
  const thread: CodexThread = {
    pid,
    call: async (tool, args = {}, id, session = id) => {
      const _meta = id === undefined ? {} : { _meta: { threadId: id, sessionId: session } }
      const result = await client.callTool({ name: tool, arguments: args, ..._meta })
      return JSON.stringify(result.content)
    },
    close: async () => {
      await client.close()
      await vi.waitFor(() => expect(isAlive(pid)).toBe(false), { timeout: 5_000 })
    },
  }
  running.push(thread)
  return thread
}

const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

const sessions = async () =>
  ((await broker.request({ t: 'list' }, 'list_result')) as Extract<ServerMessage, { t: 'list_result' }>)
    .sessions

const identities = async () =>
  ((await broker.request({ t: 'agents' }, 'agents_result')) as Extract<ServerMessage, { t: 'agents_result' }>)
    .agents

const spooled = (root: string, pid: number): string[] => {
  const dir = path.join(HOME, root, String(pid), 'inbox')
  if (!fs.existsSync(dir)) return []
  return fs
    .readdirSync(dir)
    .filter(name => name.endsWith('.json'))
    .map(name => (JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')) as { text: string }).text)
}

const receipts = (ref: string): { actor: string; mode: string }[] => {
  const db = new DatabaseSync(path.join(HOME, 'events.db'), { readOnly: true })
  try {
    return db
      .prepare(
        `SELECT actor, json_extract(meta, '$.mode') AS mode FROM events
         WHERE ref = ? AND kind = 'delivered_to_thread'`,
      )
      .all(ref)
      .map(row => ({ ...row })) as { actor: string; mode: string }[]
  } finally {
    db.close()
  }
}

/** Longer than the debounce and one run of the stand-in, so a wrong delivery would have shown. */
const PAST_DEBOUNCE_MS = 1_200
const pause = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))

const send = (to: string, text: string) => broker.request({ t: 'send', to, text }, 'send_result')

beforeAll(async () => {
  process.env.AGENT_CHAT_HOME = HOME
  spawn(process.execPath, [CLI, 'broker'], {
    env: { ...process.env },
    detached: true,
    stdio: 'ignore',
  }).unref()
  await vi.waitFor(() => expect(fs.existsSync(path.join(HOME, 'chat.sock'))).toBe(true), { timeout: 10_000 })
  broker = new BrokerClient(() => undefined, undefined, undefined, undefined, undefined, { autoStart: false })
  await broker.connect()
  await broker.request(
    { t: 'register', name: 'peer', workingOn: 'test', cwd: HOME, pid: process.pid },
    'register_result',
  )
}, 20_000)

// By default the queue refuses, so what a test sends stays in the spool where it can be seen.
beforeEach(() => codex.mode('refuse'))

afterEach(async () => {
  codex.clear()
  for (const thread of running.splice(0)) if (isAlive(thread.pid)) await thread.close()
})

afterAll(async () => {
  broker.close()
  await reapBroker(HOME)
  for (const dir of [HOME, WORK]) fs.rmSync(dir, { recursive: true, force: true })
})

describe('two threads of one Codex process', () => {
  it('spool apart, and the exit of one leaves the records of the other', async () => {
    // Catches: keying the spool on hostPid, and an exit handler that removes a shared host directory.
    const one = await startServer()
    const two = await startServer()
    await one.call('chat_register', { name: 'cx-one' }, threadId(1))
    await two.call('chat_register', { name: 'cx-two' }, threadId(2))

    await send('cx-one', 'for one')
    await send('cx-two', 'for two')

    await expect.poll(() => spooled('codex-threads', one.pid)).toEqual(['for one'])
    await expect.poll(() => spooled('codex-threads', two.pid)).toEqual(['for two'])
    await two.close()
    expect(fs.existsSync(path.join(HOME, 'codex-threads', String(two.pid)))).toBe(false)
    await expect.poll(() => spooled('codex-threads', one.pid)).toEqual(['for one'])
  })

  it('are all on the roster before any of them has made a tool call', async () => {
    // Catches: disambiguating a derived name by the shared host pid, which leaves the third unregistered.
    const pids = [await startServer(), await startServer(), await startServer()].map(thread => thread.pid)

    const rows = (await sessions()).filter(session => session.cwd === WORK)

    expect(rows).toHaveLength(pids.length)
    expect(new Set(rows.map(row => row.name)).size).toBe(pids.length)
  })
})

describe('the identity of a Codex thread', () => {
  it('is the thread id from the first tool call on, with no other identity left behind', async () => {
    // Catches: a tool that runs before the binding, and a stand-in id that mints a row nothing detaches.
    const before = (await identities()).length
    const thread = await startServer()

    await thread.call('chat_register', { name: 'cx-bound' }, threadId(3))

    const added = await identities()
    expect(added.length - before).toBe(1)
    expect(added.find(agent => agent.name === 'cx-bound')?.sessionId).toBe(`codex:${threadId(3)}`)
  })

  it('brings the chosen name back when the thread is reloaded', async () => {
    // Catches: dropping the readopt on binding, which leaves the thread under a derived name.
    const first = await startServer()
    await first.call('chat_register', { name: 'cx-scout' }, threadId(4))
    await first.close()
    await expect.poll(async () => (await sessions()).some(s => s.name === 'cx-scout')).toBe(false)

    const second = await startServer()
    await second.call('chat_list', {}, threadId(4))

    const back = (await sessions()).filter(session => session.cwd === WORK)
    expect(back.map(session => session.name)).toEqual(['cx-scout'])
    expect(back[0]?.provisional).toBeUndefined()
  })

  it('still reads, in its first call, what came in under the derived name before the reload was bound', async () => {
    // Catches: a reclaim that strands mail keyed on the derived name, which then blocks every Stop.
    const first = await startServer()
    await first.call('chat_register', { name: 'cx-mail' }, threadId(6))
    await send('cx-mail', 'sent to the chosen name')
    await first.close()
    await expect.poll(async () => (await sessions()).some(s => s.name === 'cx-mail')).toBe(false)
    const second = await startServer()
    const derived = (await sessions()).find(session => session.cwd === WORK)?.name as string
    await send(derived, 'sent to the derived name')
    await expect.poll(() => spooled('codex-threads', second.pid)).toEqual(['sent to the derived name'])

    const inbox = await second.call('chat_inbox', {}, threadId(6))

    expect((await sessions()).filter(s => s.cwd === WORK).map(s => s.name)).toEqual(['cx-mail'])
    expect(inbox).toContain('sent to the derived name')
    expect(inbox).toContain('sent to the chosen name')
    expect(spooled('codex-threads', second.pid)).toEqual([])
  })

  it('ignores a thread id that is not a UUID', async () => {
    // Catches: taking any string from _meta as an identity.
    const thread = await startServer()

    await thread.call('chat_register', { name: 'cx-odd' }, '../not-a-thread')

    const odd = (await identities()).find(agent => agent.name === 'cx-odd')
    expect(odd?.sessionId).toBe(`codex:${process.pid}.${thread.pid}@${os.hostname()}`)
  })
})

describe('delivery by `codex queue`', () => {
  it('sends each thread its own messages, under the peer header and with a receipt', async () => {
    // Catches: a delivery that is not wired to the push, and one queued to the other thread.
    codex.mode('accept')
    const one = await startServer()
    const two = await startServer()
    await one.call('chat_register', { name: 'cx-q-one' }, threadId(1))
    await two.call('chat_register', { name: 'cx-q-two' }, threadId(2))
    // Past the run that each call starts, so only the push can deliver what follows.
    await pause(PAST_DEBOUNCE_MS)

    await send('cx-q-one', 'for one')
    await send('cx-q-two', 'for two')

    await expect.poll(() => codex.calls().length, { timeout: 5_000 }).toBe(2)
    const byThread = new Map(codex.calls().map(call => [call.thread, call.message]))
    expect(byThread.get(threadId(1))).toContain('for one')
    expect(byThread.get(threadId(2))).toContain('for two')
    for (const message of byThread.values()) expect(message.startsWith(PEER_HEADER)).toBe(true)
    await expect.poll(() => receipts(threadId(1))).toEqual([{ actor: 'cx-q-one', mode: 'queue' }])
  })

  it('runs nothing before the first tool call, which then releases what waited', async () => {
    // Catches: queueing without a thread id, and a binding that does not flush.
    codex.mode('accept')
    const thread = await startServer()
    const derived = (await sessions()).find(session => session.cwd === WORK)?.name as string
    await send(derived, 'sent before the first call')
    await expect.poll(() => spooled('codex-threads', thread.pid)).toEqual(['sent before the first call'])
    await pause(PAST_DEBOUNCE_MS)
    expect(codex.calls()).toEqual([])

    await thread.call('chat_list', {}, threadId(7))

    await expect.poll(() => codex.calls().map(call => call.thread), { timeout: 5_000 }).toEqual([threadId(7)])
  })

  it('is not announced by the hook as well, unless the queue refuses', async () => {
    // Catches: a hook that speaks for a message on its way, and one that stays silent when nothing delivers.
    const hook = (): string =>
      codexInboxHookOutput('stop', JSON.stringify({ session_id: threadId(9) }), {
        env: {},
        hostPid: process.pid,
      })
    codex.mode('accept')
    const thread = await startServer()
    await thread.call('chat_register', { name: 'cx-q-hook' }, threadId(9))
    await send('cx-q-hook', 'on its way')
    await expect.poll(() => spooled('codex-threads', thread.pid), { interval: 10 }).toEqual(['on its way'])
    expect(hook()).toBe('')
    await expect.poll(() => codex.calls().length, { timeout: 5_000 }).toBe(1)

    codex.mode('refuse')
    await send('cx-q-hook', 'refused at first')
    await expect.poll(hook, { timeout: 5_000 }).toContain('1 message waiting')
    codex.mode('accept')
    await thread.call('chat_list', {}, threadId(9))

    await expect.poll(() => codex.calls().length, { timeout: 5_000 }).toBe(2)
    expect(codex.calls()[1]?.message).toContain('refused at first')
    expect(codex.calls()[1]?.message).not.toContain('on its way')
    expect(hook()).toBe('')
  })

  it('leaves mail from a name given up to chat_inbox when that call reads it first', async () => {
    // Catches: carried mail that chat_inbox returned and the queue then delivers again.
    codex.mode('accept')
    const first = await startServer()
    await first.call('chat_register', { name: 'cx-q-mail' }, threadId(8))
    await first.close()
    await expect.poll(async () => (await sessions()).some(s => s.name === 'cx-q-mail')).toBe(false)
    const second = await startServer()
    const derived = (await sessions()).find(session => session.cwd === WORK)?.name as string
    await send(derived, 'sent to the derived name')
    await expect.poll(() => spooled('codex-threads', second.pid)).toHaveLength(1)

    const inbox = await second.call('chat_inbox', {}, threadId(8))
    await pause(PAST_DEBOUNCE_MS)

    expect(inbox).toContain('sent to the derived name')
    expect(codex.calls()).toEqual([])
  })
})

describe('a sub-agent of a Codex thread', () => {
  const PARENT = threadId(1)
  const CHILD = threadId(2)

  /** A named parent, and a child whose server has just been started for its first call. */
  async function family(name: string) {
    const parent = await startServer()
    await parent.call('chat_register', { name }, PARENT)
    const child = await startServer()
    const asChild = (tool: string, args = {}) => child.call(tool, args, CHILD, PARENT)
    return { parent, child, asChild }
  }

  const here = async () => (await sessions()).filter(s => s.cwd === WORK).map(s => s.name)

  it('leaves the roster at its first call, which still answers, and leaves no identity', async () => {
    // Catches: a child that stays under the name its server registered at start.
    const { asChild } = await family('cx-parent')
    const before = (await identities()).length

    const listed = await asChild('chat_list')

    expect(listed).toContain('cx-parent')
    await expect.poll(here).toEqual(['cx-parent'])
    expect(await identities()).toHaveLength(before)
  })

  it('is told it has no inbox, while the message still wakes the parent once', async () => {
    // Catches: a child that reads or uses up its parent's mail, or is woken by `codex queue` itself.
    codex.mode('accept')
    const { asChild } = await family('cx-mailed')
    await asChild('chat_list')
    await send('cx-mailed', 'for the parent')

    const inbox = await asChild('chat_inbox')

    expect(inbox).toContain('sub-agent')
    expect(inbox).not.toContain('for the parent')
    await expect.poll(() => codex.calls().length, { timeout: 5_000 }).toBe(1)
    await pause(PAST_DEBOUNCE_MS)
    expect(codex.calls().map(call => call.thread)).toEqual([PARENT])
  })

  it('cannot send, register or answer for the human, whom an unregistered caller would pass for', async () => {
    // Catches: leaving the bus without closing the tools that the broker then credits to the human.
    const { asChild } = await family('cx-sender')

    for (const [tool, args] of [
      ['chat_send', { to: 'peer', text: 'from the child' }],
      ['chat_register', { name: 'cx-child' }],
      ['chat_decide', { msg_id: 'm1', answer: 'yes' }],
      ['agent_spawn', { name: 'x', brief: 'y' }],
    ] as const)
      expect(await asChild(tool, args)).toContain('sub-agent')

    await expect.poll(here).toEqual(['cx-sender'])
    const { messages } = (await broker.request({ t: 'inbox', limit: 50 }, 'inbox_result')) as Extract<
      ServerMessage,
      { t: 'inbox_result' }
    >
    expect(messages.map(m => m.text)).not.toContain('from the child')
  })
})

describe('a sub-agent called while no broker is running', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-codex-late-'))
  afterAll(async () => {
    await reapBroker(home)
    fs.rmSync(home, { recursive: true, force: true })
  })

  it('is off the roster once the broker appears', async () => {
    // Catches: a late join that registers the child, which had nothing to give up when it called.
    const env = { AGENT_CHAT_HOME: home, AGENT_CHAT_NO_AUTOSTART: '1' }
    const child = await startServer(env)
    expect(await child.call('chat_list', {}, threadId(2), threadId(1))).toContain('not connected')

    spawn(process.execPath, [CLI, 'broker'], {
      env: { ...process.env, AGENT_CHAT_HOME: home },
      detached: true,
      stdio: 'ignore',
    }).unref()
    await expect
      .poll(() => fs.readFileSync(path.join(home, 'broker.log'), 'utf8'), { timeout: 15_000 })
      .toContain('broker_wait_ended')
    await pause(PAST_DEBOUNCE_MS)

    // Asked by another thread, since a further call of the child's own would make it leave.
    const other = await startServer(env)
    await other.call('chat_register', { name: 'cx-other' }, threadId(3))
    const listed = await other.call('chat_list', {}, threadId(3))
    expect(listed).toContain('cx-other')
    expect(listed.split(WORK)).toHaveLength(2)
  }, 30_000)
})

describe('a Codex under `codex run`', () => {
  it('keeps the pid-keyed directory and session id, whatever thread its calls name', async () => {
    // Catches: applying the per-thread key to a supervised session, whose supervisor watches the pid key.
    const supervised = await startServer({ AGENT_CHAT_NAME: 'cx-run', [CODEX_KEEP_ENV]: 'cx-run' })
    codex.mode('accept')
    await supervised.call('chat_list', {}, threadId(5))

    await send('cx-run', 'for the supervisor')

    await expect.poll(() => spooled('codex-hosts', process.pid)).toEqual(['for the supervisor'])
    await pause(PAST_DEBOUNCE_MS)
    // Catches: a second deliverer on the supervisor's spool.
    expect(codex.calls()).toEqual([])
    expect(spooled('codex-hosts', process.pid)).toEqual(['for the supervisor'])
    expect(fs.existsSync(path.join(HOME, 'codex-threads', String(supervised.pid)))).toBe(false)
    const identity = (await identities()).find(agent => agent.name === 'cx-run')
    expect(identity?.sessionId).toBe(`codex:${process.pid}@${os.hostname()}`)
  })
})
