import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AgentLog, foldAgent, groupByAgent } from '../agents/identity.js'
import { gather } from '../agents/ledger/verifier.js'
import { EventLog, type AgentEventRow } from '../broker/event-log.js'
import type { AppendInput, EventStore } from '../broker/event-store.js'
import type { AgentIdentity } from '../protocol.js'

/**
 * CC-1782: one `AgentLog` lives as long as the broker and folds only what was appended. Whatever
 * lands, it must read the same as a fold of the whole log, order included.
 */

let dir: string
let log: EventLog
let now: number

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-chat-fold-'))
  process.env.AGENT_CHAT_HOME = dir
  log = new EventLog(path.join(dir, 'events.db'), { durable: false })
  now = 1_000
  vi.spyOn(Date, 'now').mockImplementation(() => now)
})

afterEach(() => {
  vi.restoreAllMocks()
  log.close()
  delete process.env.AGENT_CHAT_HOME
  fs.rmSync(dir, { recursive: true, force: true })
})

const fullFold = (rows: readonly AgentEventRow[]): AgentIdentity[] =>
  [...groupByAgent(rows).values()]
    .flatMap(group => foldAgent(group) ?? [])
    .sort((a, b) => b.spawnedAt - a.spawnedAt)

const spawn = (id: string, name: string, meta: Record<string, string> = {}): AppendInput => ({
  kind: 'agent_spawned',
  actor: 'human',
  target: name,
  msgId: id,
  body: `brief for ${name}`,
  meta: { profile: 'reader', ...meta },
})

const on = (kind: AppendInput['kind'], ref: string, actor: string, meta?: Record<string, string>) =>
  ({ kind, ref, actor, ...(meta ? { meta } : {}) }) satisfies AppendInput

/** Each step names how far the clock moves first; 0 makes a tie, a negative one a clock set back. */
const STEPS: [string, number, AppendInput][] = [
  ['a first spawn', 10, spawn('a1', 'scout')],
  ['a second spawn in the same millisecond', 0, spawn('a2', 'runner')],
  ['an attach of the older agent', 10, on('agent_attached', 'a1', 'scout')],
  ['a row for an agent whose spawn has not landed', 10, on('agent_attached', 'a3', 'late')],
  ['a spawn dated before the others', -500, spawn('a4', 'early')],
  ['a detach', 600, on('agent_detached', 'a1', 'scout')],
  ['an inferred exit', 10, on('agent_exited', 'a1', 'scout', { inferred: 'true' })],
  ['an attach that disproves it', 10, on('agent_attached', 'a1', 'scout')],
  ['an adopted session', 10, spawn('a5', 'repo', { origin: 'adopted', provisional: 'true' })],
  ['its rename', 10, on('agent_attached', 'a5', 'chosen', { provisional: 'false' })],
  ['a spawn before the late one', 10, spawn('a6', 'tied')],
  ['the late spawn, tied with it but first seen earlier', 0, spawn('a3', 'late')],
  ['a message, which no agent folds', 10, { kind: 'message', actor: 'scout', target: 'runner', body: 'hi' }],
  ['a handoff', 10, on('agent_handoff', 'a1', 'scout')],
  ['a stand-down', 10, on('agent_stood_down', 'a1', 'scout')],
  ['a teleport successor', 10, spawn('a7', 'scout', { teleport_from: 'a1', generation: '2' })],
  ['the predecessor retiring', 10, on('agent_retired', 'a1', 'human')],
  ['a real exit', 10, on('agent_exited', 'a2', 'runner', { code: '1', crash_streak: '2' })],
  ['a resume elsewhere', 10, on('agent_resumed', 'a2', 'human', { host: 'mac', surface: 'tmux' })],
  ['a second spawn row for one id', 10, spawn('a2', 'impostor')],
  ['a row after retirement', 10, on('agent_attached', 'a1', 'scout')],
]

describe('a fold kept across appends', () => {
  it('equals a full fold after every append', () => {
    const agents = new AgentLog(log)
    for (const [step, elapsed, input] of STEPS) {
      now += elapsed
      log.append(input)

      expect(agents.roster({ includeRetired: true }), step).toEqual(fullFold(log.agentEvents()))
    }
    expect(agents.roster({ includeRetired: true })).toHaveLength(7)
  })

  it('equals a full fold when many rows land between reads', () => {
    const agents = new AgentLog(log)
    STEPS.forEach(([, elapsed, input], i) => {
      now += elapsed
      log.append(input)
      if (i % 6 === 0) agents.roster()
    })

    expect(agents.roster({ includeRetired: true })).toEqual(fullFold(log.agentEvents()))
  })

  it('refolds only the agent an appended row names', () => {
    const agents = new AgentLog(log)
    log.append(spawn('a1', 'scout'))
    log.append(spawn('a2', 'runner'))
    const before = agents.roster()
    log.append(on('agent_attached', 'a1', 'scout'))

    const after = agents.roster()

    expect(after.find(a => a.agentId === 'a2')).toBe(before.find(a => a.agentId === 'a2'))
    expect(after.find(a => a.agentId === 'a1')?.state).toBe('live')
    expect(before.find(a => a.agentId === 'a1')?.state).toBe('spawning')
  })

  it('drops what it folded from a transaction that rolled back', () => {
    const agents = new AgentLog(log)
    log.append(spawn('a1', 'scout'))
    agents.roster()
    log.ledgerHandle().exec('BEGIN IMMEDIATE')
    log.append(spawn('gone', 'rolled-back'))
    const inside = agents.roster().map(a => a.name)
    log.ledgerHandle().exec('ROLLBACK')
    log.append(spawn('a2', 'runner'))
    log.append(on('agent_attached', 'a1', 'scout'))

    expect(inside).toContain('rolled-back')
    expect(agents.roster()).toEqual(fullFold(log.agentEvents()))
  })

  it('refolds a log that is not the folded one with rows added', () => {
    for (const [, , input] of STEPS) log.append(input)
    const all = log.agentEvents()
    let rows = all
    const agents = new AgentLog({ agentEvents: () => rows } as unknown as EventStore)
    agents.roster()

    for (const next of [all.slice(0, 5), all.slice(2), all.map(row => ({ ...row })), []]) {
      rows = next
      expect(agents.roster({ includeRetired: true })).toEqual(fullFold(next))
    }
  })
})

describe('the verifier over the shared log', () => {
  it('reads the same input as over a fresh one, after every append', async () => {
    const shared = new AgentLog(log)
    const inputFrom = async (agents: AgentLog) =>
      (await gather({ db: log.ledgerHandle(), agents, list: async () => null })).input
    for (const [step, elapsed, input] of STEPS) {
      now += elapsed
      log.append(input)

      expect(await inputFrom(shared), step).toEqual(await inputFrom(new AgentLog(log)))
    }

    const { fold } = await inputFrom(shared)
    const attaches = log.agentEvents().filter(row => row.kind === 'agent_attached' && row.ref === 'a1')
    expect(fold.find(entry => entry.agentId === 'a1')).toMatchObject({
      handedOff: true,
      lastAttachedAt: attaches.at(-1)?.ts,
    })
    expect(fold.find(entry => entry.agentId === 'a7')).toMatchObject({ teleportFrom: 'a1', handedOff: false })
    expect(fold.find(entry => entry.agentId === 'a7')).not.toHaveProperty('lastAttachedAt')
  })
})
