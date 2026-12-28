import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BrokerCore, type Conn } from '../broker/core.js'
import { EventLog } from '../broker/event-log.js'
import { Registry } from '../broker/registry.js'
import { SocketServer } from '../broker/socket.js'
import { STALE_ASKER_SWEEP_MS, startStaleAskerSweep, sweepStaleAskers } from '../broker/stale-asker.js'
import type { BrokerClient } from '../client/broker-client.js'
import type { VerbContext } from '../cli/command.js'
import { queueReadVerb } from '../cli/verbs/queue-read.js'
import { reopenVerb } from '../cli/verbs/reopen.js'
import { readLedgerFacts } from '../digest/ledger.js'
import type { ClientMessage, ServerMessage } from '../protocol.js'

const DAY = 24 * 3_600_000
const T0 = new Date(2026, 8, 1, 9, 0).getTime()
const dirs: string[] = []

beforeEach(() => {
  vi.useFakeTimers({ now: T0 })
})

afterEach(() => {
  vi.useRealTimers()
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-chat-stale-asker-'))
  dirs.push(dir)
  const db = path.join(dir, 'events.db')
  const core = new BrokerCore(() => undefined, {
    events: new EventLog(db),
    registry: new Registry<Conn>(),
    isSeat: name => name === 'seat-a',
  })
  const server = new SocketServer(core)
  const connect = () => {
    const frames: ServerMessage[] = []
    const conn = {
      write: (line: string) => frames.push(JSON.parse(line) as ServerMessage),
    } as unknown as Conn
    return { conn, frames }
  }
  const request = async (frame: ClientMessage, expected: string) => {
    const human = connect()
    server.handleMessage(human.conn, frame)
    return human.frames.find(f => f.t === expected)
  }
  const ctx: VerbContext = {
    warnings: [],
    format: 'human',
    withBroker: async fn => fn({ request } as unknown as BrokerClient),
  }
  return { core, server, connect, ctx, db }
}

type Core = ReturnType<typeof setup>['core']

const spawn = (core: Core, name: string, id: string, meta: Record<string, string> = {}) =>
  core.append({ kind: 'agent_spawned', actor: 'coord', target: name, msgId: id, body: 'work', meta })
const retire = (core: Core, name: string, id: string) =>
  core.append({ kind: 'agent_retired', actor: 'coord', target: name, ref: id, body: 'done' })
const ask = (core: Core, actor: string, meta: Record<string, string> = {}) =>
  core.append({ kind: 'question', actor, target: 'human', body: `${actor} asks`, meta }).msgId
const openIds = (core: Core) => core.events.humanQueue().map(item => item.msgId)

function askFromRetired(core: Core): string {
  spawn(core, 'scout', 'a1')
  const msgId = ask(core, 'scout')
  retire(core, 'scout', 'a1')
  return msgId
}

describe('closing a question whose asker is gone (CC-1777)', () => {
  it('an ask from a retired agent closes as stale-asker and lists in the closed log', async () => {
    const { core, ctx } = setup()
    const msgId = askFromRetired(core)

    expect(sweepStaleAskers(core)).toEqual([msgId])

    expect(openIds(core)).toEqual([])
    const row = core.events.history(10).find(item => item.kind === 'resolution')
    expect(row).toMatchObject({ text: 'stale-asker', meta: { ref: msgId, status: 'stale-asker' } })
    const listed = await queueReadVerb.run({ closed: true }, ctx)
    expect(listed.lines.join('\n')).toContain(`${msgId}  scout (retired)`)
  })

  it('an ask whose asker was last seen 8 days ago closes as stale-asker; one seen 6 days ago stays open', () => {
    const { core } = setup()
    const old = ask(core, 'long-gone')
    vi.setSystemTime(T0 + 2 * DAY)
    const recent = ask(core, 'just-away')
    vi.setSystemTime(T0 + 8 * DAY)

    expect(sweepStaleAskers(core)).toEqual([old])

    expect(openIds(core)).toEqual([recent])
    expect(core.events.staleAskerClosed()).toMatchObject([{ msgId: old, reason: 'absent' }])
  })

  it('counts any later row from the asker as being seen', () => {
    const { core } = setup()
    const msgId = ask(core, 'quiet')
    vi.setSystemTime(T0 + 5 * DAY)
    core.append({ kind: 'deregistered', actor: 'quiet' })
    vi.setSystemTime(T0 + 8 * DAY)

    expect(sweepStaleAskers(core)).toEqual([])
    expect(openIds(core)).toEqual([msgId])
  })

  it('leaves a connected asker, a teleported one and a seat with a retired occupant open', () => {
    const { core, server, connect } = setup()
    spawn(core, 'mover', 'm1')
    const moved = ask(core, 'mover')
    spawn(core, 'mover', 'm2', { teleport_from: 'm1' })
    retire(core, 'mover', 'm1')
    spawn(core, 'seat-a', 's1')
    const seat = ask(core, 'seat-a')
    retire(core, 'seat-a', 's1')
    expect(sweepStaleAskers(core)).toEqual([])

    const register = { t: 'register', name: 'live', workingOn: 'w', cwd: '/tmp', pid: 1 } as const
    server.handleMessage(connect().conn, register)
    const live = ask(core, 'live')
    vi.setSystemTime(T0 + 8 * DAY)

    expect(sweepStaleAskers(core)).toEqual([moved, seat])
    expect(openIds(core)).toEqual([live])
  })

  it('leaves a service question, a kinded notice and an endorsement request open', () => {
    const { core } = setup()
    ask(core, 'gate-notifier', { source: 'service' })
    core.append({
      kind: 'notice',
      actor: 'gone',
      target: 'human',
      body: 'PR',
      meta: { kind: 'ready-to-merge' },
    })
    core.append({ kind: 'endorse_request', actor: 'gone', target: 'human', body: 'go' })
    vi.setSystemTime(T0 + 8 * DAY)

    expect(sweepStaleAskers(core)).toEqual([])
    expect(openIds(core)).toHaveLength(3)
  })

  it('waits one interval before the first sweep, so sessions can reconnect to a new broker', () => {
    const { core } = setup()
    const msgId = askFromRetired(core)

    const stop = startStaleAskerSweep(core)
    expect(openIds(core)).toEqual([msgId])
    vi.advanceTimersByTime(STALE_ASKER_SWEEP_MS)
    stop()

    expect(openIds(core)).toEqual([])
  })
})

describe('agent-chat reopen (CC-1777)', () => {
  it('reopen restores a stale-asker close to open', async () => {
    const { core, ctx, db } = setup()
    const msgId = askFromRetired(core)
    sweepStaleAskers(core)

    expect(await reopenVerb.run({ id: msgId }, ctx)).toMatchObject({ ok: true })

    expect(openIds(core)).toEqual([msgId])
    expect(core.events.isOpen(msgId)).toBe(true)
    expect(core.events.staleAskerClosed()).toEqual([])
    expect(readLedgerFacts(db, 0, Date.now()).escalations.map(e => e.msgId)).toEqual([msgId])
    // The asker is still retired: the next sweep must not undo the human's reopen.
    expect(sweepStaleAskers(core)).toEqual([])
    expect(core.answer(msgId, 'yes', 'cli').ok).toBe(true)
    expect(openIds(core)).toEqual([])
  })

  it('refuses an item the human dismissed', async () => {
    const { core, ctx } = setup()
    const msgId = ask(core, 'scout')
    core.dismiss(msgId)

    const result = await reopenVerb.run({ id: msgId }, ctx)

    expect(result).toMatchObject({ ok: false, errors: [`${msgId} is not closed as stale-asker`] })
    expect(openIds(core)).toEqual([])
  })
})
