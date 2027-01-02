import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type net from 'node:net'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { autoAttach } from './broker-harness.js'
import { BrokerCore, type Conn } from '../broker/core.js'
import { EventLog } from '../broker/event-log.js'
import { Registry } from '../broker/registry.js'
import { Semaphore } from '../agents/semaphore.js'
import { RELAUNCH_RETRY_MS, Supervisor } from '../agents/supervisor.js'
import {
  HANDOFF_MAX_BYTES,
  LAND_WINDOW_MS,
  PANE_EXIT_TIMEOUT_MS,
  PANE_SETTLE_MS,
  PARK_LINE,
  REMOTE_LAUNCH_TIMEOUT_MS,
} from '../agents/teleport.js'
import { planPath, readRuntimeState, supersededMarkerPath } from '../agents/launch-files.js'
import { transcriptPath } from '../agents/transcript.js'
import { staleGuardOutput } from '../cli/verbs/stale-session-guard.js'
import { logPath, profilesDir } from '../paths.js'
import type { LaunchPlan } from '../agents/types.js'
import type { MachineLimits, MemoryReading } from '../agents/machine-guard.js'
import { CLEAR_HEADROOM, SPAWN_HEADROOM_LIMITS } from './helpers/headroom.js'
import type { ArgvReader } from '../broker/host-channels.js'
import type { JournalEntry } from '../agents/seats/journal-line.js'
import type { SeatTeleportDeps } from '../agents/seats/teleport-state.js'
import type { ShepherdRow } from '../shepherd-client.js'
import { SocketServer } from '../broker/socket.js'
import type { DecisionCitation, DeliveredMessage, ServerMessage } from '../protocol.js'

/**
 * CC-20 — teleport. What is being proved is that a session can end itself into a
 * successor without losing the three things a naive implementation loses: its
 * NAME (peers keep addressing something real), its ISOLATION (the descendant
 * stands in the predecessor's tree rather than allocating over it or deleting
 * it), and its DEPTH (succession is not branching, so a long-lived agent does
 * not run out of teleports).
 *
 * Nothing here launches a process or signals one. `process.kill` and the spawn
 * used by the headless surface are the two OS boundaries, and both are faked —
 * a test that really signalled would be killing whatever pid it invented.
 */

const tmpDirs: string[] = []
let core: BrokerCore
let supervisor: Supervisor
let stopAutoAttach: () => void
let killed: Array<{ pid: number; signal: string }>
/** When each pid was first signalled, so a liveness probe can answer from the fake clock. */
let signalledAt: Map<number, number>
/** CC-402: how long a signalled predecessor takes to exit; Infinity never exits. */
let exitDelayMs: number
/** Everything the broker pushed to a live session, so "was it told?" is answerable. */
let delivered: Array<{ conn: Conn; text: string; message: DeliveredMessage }>

const COUNTDOWN_MS = 1000

function makeCore(): BrokerCore {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-chat-tele-'))
  tmpDirs.push(dir)
  process.env.AGENT_CHAT_HOME = dir
  // The appendix reads seat files under the active-work root; this keeps it off the developer's own.
  process.env.AGENT_CHAT_ACTIVE_WORK_ROOT = path.join(dir, 'active-work')
  return new BrokerCore((conn, message) => delivered.push({ conn, text: message.text, message }), {
    events: new EventLog(path.join(dir, 'events.db')),
    registry: new Registry<Conn>(),
  })
}

function workspace(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-chat-ws-'))
  tmpDirs.push(dir)
  return dir
}

const fakeConn = (): Conn => ({}) as unknown as net.Socket

/**
 * Launches nothing. The visible surfaces matter here — teleport branches on
 * whether a human can see the predecessor — so iTerm is faked rather than
 * refused: `platform: darwin` plus a script runner that reports iTerm running
 * and hands back a pane id. No AppleScript reaches the machine, and no window
 * opens on whatever laptop is running the suite.
 */
/** CC-863: no teleport here may reach the owner's seat logs or the real Shepherd, whatever its name. */
const isolatedSeatTeleport = (): SeatTeleportDeps => ({
  autonomyRoot: workspace(),
  now: () => new Date(),
  shepherd: async () => undefined,
})

function makeSupervisor(
  semaphore?: Semaphore,
  argvReader: ArgvReader = () => 'claude',
  seatTeleport: SeatTeleportDeps = isolatedSeatTeleport(),
  platform: NodeJS.Platform = 'darwin',
): Supervisor {
  supervisor = new Supervisor(core, {
    countdownMs: COUNTDOWN_MS,
    seatTeleport,
    argvReader,
    launcherRunning: async () => false,
    ...(semaphore ? { semaphore } : {}),
    surface: {
      platform,
      spawn: () => ({ pid: 4242, unref: () => undefined, once: () => undefined }),
      runAppleScript: script => Promise.resolve(script.includes('is running') ? 'true' : 'fake-pane-uuid'),
    },
  })
  return supervisor
}

/** A spawned agent, live and tracked, ready to teleport. */
async function spawnAgent(over: Record<string, unknown> = {}): Promise<string> {
  const result = await supervisor.spawn({
    name: 'scout',
    profile: 'explorer',
    brief: 'read the log',
    requestedBy: 'human',
    cwd: workspace(),
    isolation: 'none',
    surface: 'headless',
    ...over,
  })
  expect(result.ok).toBe(true)
  return result.agentId as string
}

/** Installs a coordinator profile, the only kind that may run with Remote Control (CC-163). */
function installCoordinatorProfile(extra: Record<string, unknown> = {}): string {
  fs.mkdirSync(profilesDir(), { recursive: true })
  const profile = {
    model: 'opus',
    allowedTools: ['Read'],
    isolation: 'none',
    surface: 'iterm-pane',
    role: 'coordinator',
    ...extra,
  }
  fs.writeFileSync(path.join(profilesDir(), 'lead.json'), JSON.stringify(profile))
  return 'lead'
}

/** An ordinary human-started session, adopted the way `chat_register` adopts one. */
function adoptSession(name: string, cwd: string): string {
  const conn = fakeConn()
  core.register(conn, {
    t: 'register',
    name,
    workingOn: 'the thing that motivated all this',
    cwd,
    pid: 111,
    sessionId: 'session-uuid-1',
    hostPid: 222,
    host: os.hostname(),
  })
  const agentId = core.registry.entryFor(conn)?.agentId
  expect(agentId).toBeDefined()
  // Dropped again so presence is gone: these tests drive the supervisor directly
  // rather than through a socket, and a connection left open would make the
  // descendant wait out the whole name-free window for a peer that cannot exit.
  core.drop(conn)
  return agentId as string
}

const subject = (agentId: string, over: Record<string, unknown> = {}) => ({
  agentId,
  name: 'scout',
  cwd: workspace(),
  hostPid: 9999,
  host: os.hostname(),
  tags: [] as string[],
  subscriptions: [],
  ...over,
})

const kinds = (): string[] => core.events.agentEvents().map(r => r.kind)

const rowsFor = (agentId: string) =>
  core.events.agentEvents().filter(r => r.ref === agentId || r.msgId === agentId)

const spawnRowFor = (agentId: string) =>
  core.events.agentEvents().find(r => r.kind === 'agent_spawned' && r.msgId === agentId)

const planFor = (agentId: string): LaunchPlan =>
  JSON.parse(fs.readFileSync(planPath(agentId), 'utf8')) as LaunchPlan

const readBrokerLog = (): string => fs.readFileSync(logPath(), 'utf8')

const refusals = (): Array<Record<string, unknown>> =>
  readBrokerLog()
    .split('\n')
    .filter(line => line.includes('"teleport_refused"'))
    .map(line => JSON.parse(line) as Record<string, unknown>)

/** A successor's first turn up to the broker's appendix (CC-524), which is everything the predecessor wrote. */
const handoffPart = (agentId: string): string =>
  (planFor(agentId).stdin ?? '').split('\n\n---\n\n## Broker appendix')[0] ?? ''

/** Swaps every launched handle's launchFailed for one the test settles; returns the trigger. */
function controlLaunchFailed(): (reason: string) => void {
  let trigger: (reason: string) => void = () => undefined
  const failed = new Promise<string>(resolve => (trigger = resolve))
  const launchOn = (supervisor as unknown as { launchOn: (...a: unknown[]) => Promise<object> }).launchOn
  vi.spyOn(supervisor as unknown as { launchOn: typeof launchOn }, 'launchOn').mockImplementation(
    async (...args: unknown[]) => ({ ...(await launchOn.apply(supervisor, args)), launchFailed: failed }),
  )
  return trigger
}

beforeEach(() => {
  vi.useFakeTimers()
  killed = []
  signalledAt = new Map()
  exitDelayMs = 0
  delivered = []
  vi.spyOn(process, 'kill').mockImplementation((pid: number, signal?: unknown) => {
    // CC-402: a liveness probe, answered as a predecessor that exits on its first SIGTERM.
    if (signal === 0) {
      const at = signalledAt.get(pid)
      if (at !== undefined && Date.now() >= at + exitDelayMs)
        throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' })
      return true
    }
    if (!signalledAt.has(pid)) signalledAt.set(pid, Date.now())
    killed.push({ pid, signal: String(signal) })
    return true
  })
  core = makeCore()
  stopAutoAttach = autoAttach(core)
  makeSupervisor()
})

afterEach(() => {
  stopAutoAttach()
  supervisor?.close()
  vi.restoreAllMocks()
  vi.useRealTimers()
  delete process.env.AGENT_CHAT_HOME
  delete process.env.AGENT_CHAT_ACTIVE_WORK_ROOT
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

describe('what teleport refuses before it commits to anything', () => {
  it('lets the same session teleport once the question is answered', async () => {
    const agentId = await spawnAgent()
    const { msgId } = core.append({ kind: 'question', actor: 'scout', target: 'human', body: 'q' })
    core.answer(msgId, 'main', 'cli')

    expect((await supervisor.teleport({ subject: subject(agentId), handoff: 'ok' })).ok).toBe(true)
  })

  /** CC-1089: the successor keeps the name, so a question it is told about is not abandoned. */
  it('teleports with two open questions when the handoff names both ids', async () => {
    const agentId = await spawnAgent()
    const first = core.append({ kind: 'question', actor: 'scout', target: 'human', body: 'merge #12?' })
    const second = core.append({ kind: 'question', actor: 'scout', target: 'human', body: 'tag v2?' })
    const handoff = `Open asks: ${first.msgId} (merge #12?) and ${second.msgId} (tag v2?)`

    const result = await supervisor.teleport({ subject: subject(agentId), handoff })

    expect(result.ok).toBe(true)
    const row = rowsFor(agentId).find(r => r.kind === 'agent_handoff')
    expect(row?.meta.questions).toBe(`${first.msgId},${second.msgId}`)
  })

  /** Truncation would drop the tail, and the tail is what was already tried. */
  it('refuses an oversized handoff rather than truncating it', async () => {
    const agentId = await spawnAgent()
    const huge = 'x'.repeat(HANDOFF_MAX_BYTES + 1)

    const result = await supervisor.teleport({ subject: subject(agentId), handoff: huge })

    expect(result.ok).toBe(false)
    expect(result.reason).toMatch(/refused rather than truncated/)
    expect(kinds()).not.toContain('agent_handoff')
  })

  /**
   * Ending the MCP subprocess instead of Claude Code is the measured failure of
   * §5.1: the host restarts the server, the session's tools keep working, and it
   * is silently deregistered from a bus it cannot tell it has fallen off. If the
   * one pid that ends the session was never reported, teleport does not proceed.
   */
  it('refuses a session that never reported the pid of Claude Code itself', async () => {
    const agentId = await spawnAgent()

    // The key is REMOVED rather than set to undefined: `exactOptionalPropertyTypes`
    // is on, and an absent field is what an older MCP server actually sends.
    const { hostPid: _unreported, ...withoutPid } = subject(agentId)
    const result = await supervisor.teleport({ subject: withoutPid, handoff: 'ok' })

    expect(result.ok).toBe(false)
    expect(result.reason).toMatch(/pid of Claude Code/)
    expect(killed).toEqual([])
  })

  it('warns about messages that arrived, but does not refuse on them', async () => {
    const agentId = await spawnAgent()
    core.append({ kind: 'message', actor: 'peer', target: 'scout', body: 'have you seen this' })

    const result = await supervisor.teleport({ subject: subject(agentId), handoff: 'ok' })

    expect(result.ok).toBe(true)
    expect(result.warnings?.[0]).toMatch(/1 message\(s\) arrived/)
  })
})

/** CC-1503: open questions move with the name; teleport never refuses on one. */
describe('open questions across a teleport', () => {
  const CITATION: DecisionCitation = {
    precedent: 'transcript session abc tool_use toolu_1: "Keep going while ready work exists" (2026-09-20)',
    class: 'session_control',
    basis: 'precedent',
    reversible: 'the asker stops at its next boundary',
  }

  const ask = (body: string): string =>
    core.append({ kind: 'question', actor: 'scout', target: 'human', body }).msgId

  /** Teleports `scout` with a handoff that names none of its questions, and returns the successor id. */
  async function teleportScout(): Promise<string> {
    const agentId = await spawnAgent()
    const result = await supervisor.teleport({
      subject: subject(agentId),
      handoff: 'mid-way through the slice',
    })
    await vi.advanceTimersByTimeAsync(0)
    expect(result.ok).toBe(true)
    return result.agentId as string
  }

  /** The successor's own connection, registered under the name it kept. */
  function successorConn(): { conn: Conn; frames: ServerMessage[] } {
    const frames: ServerMessage[] = []
    const conn = {
      write: (line: string) => frames.push(JSON.parse(line) as ServerMessage),
    } as unknown as Conn
    core.register(conn, { t: 'register', name: 'scout', workingOn: 'the slice', cwd: workspace(), pid: 1 })
    return { conn, frames }
  }

  it('teleports with two open questions the handoff does not name, and lists both for the successor', async () => {
    const first = ask('keep going on slice two?')
    const second = ask('which fixture name reads better?')

    const successor = await teleportScout()

    const stdin = planFor(successor).stdin ?? ''
    expect(stdin).toContain('Open chat_ask questions (2); the answers come to you:')
    expect(stdin).toContain(`- ${first}: keep going on slice two?`)
    expect(stdin).toContain(`- ${second}: which fixture name reads better?`)
    expect(refusals()).toEqual([])
  })

  it('delivers answers to pre-teleport questions to the successor, with their provenance', async () => {
    const byHuman = ask('which fixture name reads better?')
    const byDecider = ask('keep going on slice two?')
    await teleportScout()
    const { conn } = successorConn()

    expect(core.answer(byHuman, 'the shorter one', 'cli')).toEqual({ ok: true })
    expect(core.decide('decider', byDecider, 'yes, continue', CITATION)).toEqual({ ok: true })

    const toSuccessor = delivered.filter(d => d.conn === conn).map(d => d.message)
    expect(toSuccessor).toEqual([
      expect.objectContaining({ from: 'human', inReplyTo: byHuman, text: 'the shorter one' }),
      expect.objectContaining({ from: 'decider', inReplyTo: byDecider, provenance: 'decided' }),
    ])
    expect(toSuccessor[0]).not.toHaveProperty('provenance')
  })

  it('closes a pre-teleport question the successor withdraws itself exactly once', async () => {
    const msgId = ask('keep going on slice two?')
    await teleportScout()
    const server = new SocketServer(core)
    try {
      const { conn, frames } = successorConn()

      server.handleMessage(conn, { t: 'dismiss', msgId })
      server.handleMessage(conn, { t: 'dismiss', msgId })

      const results = frames.filter(f => f.t === 'answer_result')
      expect(results).toEqual([
        { t: 'answer_result', ok: true },
        { t: 'answer_result', ok: false, reason: `${msgId} is not an open item` },
      ])
      expect(core.answer(msgId, 'too late', 'cli').ok).toBe(false)
      const closing = core.events
        .since(0, 10_000)
        .filter(r => r.ref === msgId && (r.kind === 'resolution' || r.kind === 'answer'))
      expect(closing).toHaveLength(1)
      expect(core.events.openQuestions('scout')).toEqual([])
    } finally {
      server.close()
    }
  })
})

describe('a headless predecessor', () => {
  it('completes with no countdown, in the order the design fixes', async () => {
    const agentId = await spawnAgent()

    const result = await supervisor.teleport({ subject: subject(agentId), handoff: 'here is what I knew' })
    await vi.advanceTimersByTimeAsync(0)

    // No countdown: nobody is watching a headless agent's pane, so the 30
    // seconds would buy a veto no one is positioned to exercise.
    expect(result.countdownMs).toBeUndefined()
    const sequence = rowsFor(agentId).map(r => r.kind)
    expect(sequence).toEqual([
      'isolation_allocated',
      'agent_spawned',
      // The predecessor's own registration, which `spawnAgent` now has to
      // produce because a spawn is not reported until it lands (CC-95).
      'agent_attached',
      'agent_handoff',
      'agent_stood_down',
      'agent_retired',
    ])
  })

  it('marks the predecessor superseded once its successor is recorded, and never the successor (CC-762)', async () => {
    const agentId = await spawnAgent()

    const result = await supervisor.teleport({ subject: subject(agentId), handoff: 'h' })
    await vi.advanceTimersByTimeAsync(0)

    expect(fs.existsSync(supersededMarkerPath(agentId))).toBe(true)
    expect(fs.existsSync(supersededMarkerPath(result.agentId as string))).toBe(false)
  })

  it('leaves the predecessor unmarked when no successor was recorded, so its resume still takes turns (CC-762)', async () => {
    const agentId = await spawnAgent()
    vi.spyOn(supervisor as unknown as { successorPlan: () => never }, 'successorPlan').mockImplementation(
      () => {
        throw new Error('plan failed')
      },
    )

    await supervisor.teleport({ subject: subject(agentId), handoff: 'h' })
    await vi.advanceTimersByTimeAsync(0)

    expect(fs.existsSync(supersededMarkerPath(agentId))).toBe(false)
  })

  it('signals Claude Code, not the MCP subprocess', async () => {
    const agentId = await spawnAgent()

    await supervisor.teleport({ subject: subject(agentId, { hostPid: 31337 }), handoff: 'h' })
    await vi.advanceTimersByTimeAsync(0)

    expect(killed[0]).toEqual({ pid: 31337, signal: 'SIGTERM' })
  })

  it('records the handoff verbatim, and points at its successor', async () => {
    const agentId = await spawnAgent()
    const handoff = 'mid-way through X\n@/abs/path/notes.md'

    const result = await supervisor.teleport({ subject: subject(agentId), handoff })
    await vi.advanceTimersByTimeAsync(0)

    const row = rowsFor(agentId).find(r => r.kind === 'agent_handoff')
    expect(row?.body).toBe(handoff)
    expect(row?.meta.successor).toBe(result.agentId)
  })
})

describe('the descendant', () => {
  it('keeps the predecessor’s name and gets the handoff as its brief', async () => {
    const agentId = await spawnAgent()

    const result = await supervisor.teleport({ subject: subject(agentId), handoff: 'the handoff' })
    await vi.advanceTimersByTimeAsync(0)

    expect(result.name).toBe('scout')
    const spawn = spawnRowFor(result.agentId as string)
    expect(spawn?.target).toBe('scout')
    expect(spawn?.body).toBe(planFor(result.agentId as string).stdin)
    expect(handoffPart(result.agentId as string)).toBe('the handoff')
  })

  it('a park teleport tells the successor to ask the open question first', async () => {
    const agentId = await spawnAgent()
    const handoff = 'Open question for the human: merge #12 or wait?'

    const result = await supervisor.teleport({ subject: subject(agentId), handoff, reason: 'park' })
    await vi.advanceTimersByTimeAsync(0)

    expect(handoffPart(result.agentId as string)).toBe(`${PARK_LINE}\n\n${handoff}`)
    const row = rowsFor(agentId).find(r => r.kind === 'agent_handoff')
    expect(row?.body).toBe(handoff)
    expect(row?.meta.reason).toBe('park')
    const started = readBrokerLog()
      .split('\n')
      .filter(line => line.includes('"teleport_started"'))
      .map(line => JSON.parse(line) as Record<string, unknown>)
    expect(started.at(-1)?.reason).toBe('park')
  })

  it('carries keep_warm to the successor, and adds it to none that lacked it (CC-1754)', async () => {
    const plain = await spawnAgent()
    const first = await supervisor.teleport({ subject: subject(plain), handoff: 'the handoff' })
    await vi.advanceTimersByTimeAsync(0)
    expect(spawnRowFor(first.agentId as string)?.meta.keep_warm).toBeUndefined()

    const real = core.agents.spawnMeta.bind(core.agents)
    vi.spyOn(core.agents, 'spawnMeta').mockImplementation(id => ({ ...real(id), keep_warm: 'true' }))
    const second = await supervisor.teleport({
      subject: subject(first.agentId as string),
      handoff: 'the handoff',
    })
    await vi.advanceTimersByTimeAsync(0)

    expect(spawnRowFor(second.agentId as string)?.meta.keep_warm).toBe('true')
  })

  it('a teleport without a reason gets the handoff alone and records no reason', async () => {
    const agentId = await spawnAgent()

    const result = await supervisor.teleport({ subject: subject(agentId), handoff: 'the handoff' })
    await vi.advanceTimersByTimeAsync(0)

    expect(handoffPart(result.agentId as string)).toBe('the handoff')
    const row = rowsFor(agentId).find(r => r.kind === 'agent_handoff')
    expect(row?.meta).toEqual({ successor: result.agentId })
    expect(readBrokerLog()).not.toContain('"reason":"park"')
  })

  it('is told by the broker which agents its predecessor left running and what arrived (CC-524)', async () => {
    const agentId = await spawnAgent()
    const { msgId: child } = core.append({
      kind: 'agent_spawned',
      actor: 'scout',
      target: 'scout-helper',
      body: 'a brief',
      meta: { name: 'scout-helper', profile: 'explorer' },
    })
    core.append({ kind: 'agent_attached', actor: 'scout-helper', ref: child })
    core.append({ kind: 'message', actor: 'scout-helper', target: 'scout', body: 'Status: DONE' })

    const result = await supervisor.teleport({ subject: subject(agentId), handoff: 'the handoff' })
    await vi.advanceTimersByTimeAsync(0)

    const stdin = planFor(result.agentId as string).stdin ?? ''
    expect(stdin.startsWith('the handoff\n\n---\n\n## Broker appendix')).toBe(true)
    expect(stdin).toContain('- scout-helper (profile explorer, live)')
    expect(stdin).toContain('Inbox: 1 message(s) arrived for scout')
    expect(stdin).toContain('Open chat_ask questions: none.')
  })

  it('shows the successor a restated question answered while it was starting (CC-1089)', async () => {
    const agentId = await spawnAgent()
    const { msgId } = core.append({ kind: 'question', actor: 'scout', target: 'human', body: 'merge #12?' })

    const stop = core.onAppend(row => {
      if (row.kind === 'agent_handoff') core.answer(msgId, 'yes, merge it', 'cli')
    })

    const result = await supervisor.teleport({ subject: subject(agentId), handoff: `open ask ${msgId}` })
    stop()
    await vi.advanceTimersByTimeAsync(0)

    const stdin = planFor(result.agentId as string).stdin ?? ''
    expect(stdin).toContain(`Answered while you were starting: ${msgId}: yes, merge it`)
    expect(stdin).toContain('Open chat_ask questions: none.')
  })

  it('warns the predecessor when an agent report arrived after its last wrap (CC-524)', async () => {
    const agentId = await spawnAgent()
    const sessions = path.join(process.env.AGENT_CHAT_ACTIVE_WORK_ROOT as string, 'init-a', 'sessions')
    fs.mkdirSync(sessions, { recursive: true })
    fs.writeFileSync(path.join(sessions, '..', 'brief.md'), '# init-a\n')
    const record = path.join(sessions, `2026-01-01-0000-${core.agents.get(agentId)?.sessionId}.md`)
    fs.writeFileSync(record, 'what the session knew\n')
    const wrapAt = new Date(Date.now() - 60_000)
    fs.utimesSync(record, wrapAt, wrapAt)
    const { msgId: child } = core.append({
      kind: 'agent_spawned',
      actor: 'scout',
      target: 'scout-helper',
      body: 'a brief',
      meta: { name: 'scout-helper', profile: 'explorer' },
    })
    core.append({ kind: 'agent_attached', actor: 'scout-helper', ref: child })
    core.append({ kind: 'message', actor: 'scout-helper', target: 'scout', body: 'Status: DONE' })

    const result = await supervisor.teleport({ subject: subject(agentId), handoff: 'h' })
    await vi.advanceTimersByTimeAsync(0)

    expect(result.warnings?.join('\n')).toContain(
      '1 agent report(s) arrived after your last active-work wrap',
    )
    expect(planFor(result.agentId as string).stdin).toContain('Wrap: 1 agent report(s) arrived after')
  })

  it('still starts, on the handoff alone, when the broker cannot build its appendix (CC-524)', async () => {
    const agentId = await spawnAgent()
    const real = core.events.openQuestions.bind(core.events)
    // The first read is preflight's; the next is the appendix's, after the predecessor stood down.
    vi.spyOn(core.events, 'openQuestions')
      .mockImplementationOnce(real)
      .mockImplementation(() => {
        throw new Error('database is locked')
      })

    const result = await supervisor.teleport({ subject: subject(agentId), handoff: 'the handoff' })
    await vi.advanceTimersByTimeAsync(0)

    expect(spawnRowFor(result.agentId as string)?.target).toBe('scout')
    expect(planFor(result.agentId as string).stdin).toBe('the handoff')
    expect(readBrokerLog()).toContain('"teleport_appendix_failed"')
    expect(readBrokerLog()).not.toContain('"teleport_failed"')
  })

  it('still teleports, without the wrap warning, when the wrap check cannot read the inbox (CC-524)', async () => {
    const agentId = await spawnAgent()
    const sessions = path.join(process.env.AGENT_CHAT_ACTIVE_WORK_ROOT as string, 'init-a', 'sessions')
    fs.mkdirSync(sessions, { recursive: true })
    fs.writeFileSync(path.join(sessions, '..', 'brief.md'), '# init-a\n')
    fs.writeFileSync(path.join(sessions, `2026-01-01-0000-${core.agents.get(agentId)?.sessionId}.md`), 'w\n')
    core.append({ kind: 'message', actor: 'a-peer', target: 'scout', body: 'hello' })
    vi.spyOn(core.events, 'inboxFor').mockImplementation(() => {
      throw new Error('database is locked')
    })

    const result = await supervisor.teleport({ subject: subject(agentId), handoff: 'the handoff' })
    await vi.advanceTimersByTimeAsync(0)

    expect(result.ok).toBe(true)
    expect(result.warnings).toHaveLength(1)
    expect(readBrokerLog()).toContain('"teleport_wrap_check_failed"')
    expect(spawnRowFor(result.agentId as string)?.target).toBe('scout')
    expect(planFor(result.agentId as string).stdin).toBe('the handoff')
  })

  /**
   * The bug waiting in the obvious implementation: reuse the ordinary parent
   * path and `depthOf` returns parent + 1, so a depth-1 agent can teleport twice
   * and then never again — losing the ability to pick up its own improvements
   * precisely because it has run long enough to need them.
   */
  it('inherits depth rather than incrementing it, and counts a generation', async () => {
    const first = await spawnAgent()
    const depthBefore = spawnRowFor(first)?.meta.depth

    const one = await supervisor.teleport({ subject: subject(first), handoff: 'h1' })
    await vi.advanceTimersByTimeAsync(0)
    const two = await supervisor.teleport({ subject: subject(one.agentId as string), handoff: 'h2' })
    await vi.advanceTimersByTimeAsync(0)

    expect(spawnRowFor(one.agentId as string)?.meta.depth).toBe(depthBefore)
    expect(spawnRowFor(two.agentId as string)?.meta.depth).toBe(depthBefore)
    expect(spawnRowFor(one.agentId as string)?.meta.generation).toBe('2')
    expect(spawnRowFor(two.agentId as string)?.meta.generation).toBe('3')
    expect(spawnRowFor(two.agentId as string)?.meta.teleport_from).toBe(one.agentId)
  })

  it('is reachable as lineage through the read model', async () => {
    const agentId = await spawnAgent()
    const result = await supervisor.teleport({ subject: subject(agentId), handoff: 'h' })
    await vi.advanceTimersByTimeAsync(0)

    expect(core.agents.stoodDown(agentId)).toBe(true)
    expect(core.agents.successorOf(agentId)?.agentId).toBe(result.agentId)
    expect(core.agents.get(result.agentId as string)?.generation).toBe(2)
    expect(core.agents.get(agentId)?.state).toBe('retired')
  })

  /**
   * §9, the part most likely to destroy work. `worktreeStrategy.allocate`
   * derives the branch and path from the agent NAME, and the descendant now
   * keeps that name — so "just let it allocate normally" is a trap that
   * sometimes doesn't spring. It inherits instead, and the predecessor is closed
   * WITHOUT a release, or the tree the descendant is about to stand in is the
   * one being deleted.
   */
  it('inherits the isolation allocation instead of re-allocating or releasing it', async () => {
    const cwd = workspace()
    const agentId = await spawnAgent({ cwd })

    const result = await supervisor.teleport({ subject: subject(agentId, { cwd }), handoff: 'h' })
    await vi.advanceTimersByTimeAsync(0)

    expect(kinds()).not.toContain('isolation_released')
    const allocated = rowsFor(result.agentId as string).find(r => r.kind === 'isolation_allocated')
    expect(allocated?.meta.inherited_from).toBe(agentId)
    expect(planFor(result.agentId as string).cwd).toBe(cwd)
  })

  /** One logical agent throughout: the budget must not see two, nor forget one. */
  it('occupies exactly the slot its predecessor held', async () => {
    const semaphore = new Semaphore(1)
    supervisor.close()
    makeSupervisor(semaphore)
    const agentId = await spawnAgent()
    expect(semaphore.inUse).toBe(1)

    const result = await supervisor.teleport({ subject: subject(agentId), handoff: 'h' })
    await vi.advanceTimersByTimeAsync(0)

    expect(semaphore.inUse).toBe(1)
    expect(semaphore.has(result.agentId as string)).toBe(true)
  })

  /**
   * CC-100. A successor continues its predecessor's work, so it keeps spending the
   * same account. Before this, a rebuilt plan dropped the config dir and a teleport
   * quietly moved a session onto whatever account the broker daemon was on — and
   * for an adopted session the observed value is the only record there is.
   */
  it('keeps the account the predecessor was spending', async () => {
    const dir = '/Users/test/.claude-profiles/workout'
    const agentId = await spawnAgent({ spawnerConfigDir: dir })

    const result = await supervisor.teleport({ subject: subject(agentId, { configDir: dir }), handoff: 'h' })
    await vi.advanceTimersByTimeAsync(0)

    expect(planFor(result.agentId as string).env.CLAUDE_CONFIG_DIR).toBe(dir)
    expect(spawnRowFor(result.agentId as string)?.meta.config_dir).toBe(dir)
  })

  // CC-200: an unset predecessor's row carries the marker, and the successor's row carries it on to the next hop.
  it('keeps CLAUDE_CONFIG_DIR unset for a predecessor a default-account session spawned', async () => {
    const agentId = await spawnAgent({ spawnerIsSession: true })

    const result = await supervisor.teleport({ subject: subject(agentId), handoff: 'h' })
    await vi.advanceTimersByTimeAsync(0)

    const plan = planFor(result.agentId as string)
    expect('CLAUDE_CONFIG_DIR' in plan.env).toBe(false)
    expect(plan.unsetEnv).toContain('CLAUDE_CONFIG_DIR')
    expect(spawnRowFor(result.agentId as string)?.meta.config_dir_unset).toBe('true')
  })

  it('sets the dir a formerly unset predecessor is now observably running on', async () => {
    const dir = '/Users/test/.claude-profiles/workout'
    const agentId = await spawnAgent({ spawnerIsSession: true })

    const result = await supervisor.teleport({ subject: subject(agentId, { configDir: dir }), handoff: 'h' })
    await vi.advanceTimersByTimeAsync(0)

    expect(planFor(result.agentId as string).env.CLAUDE_CONFIG_DIR).toBe(dir)
    expect(planFor(result.agentId as string).unsetEnv).not.toContain('CLAUDE_CONFIG_DIR')
  })

  /** The predecessor's own row answers when its connection is gone. */
  it('falls back to the account recorded on the predecessor’s spawn row', async () => {
    const dir = '/Users/test/.claude-profiles/workout'
    const agentId = await spawnAgent({ spawnerConfigDir: dir })

    const result = await supervisor.teleport({ subject: subject(agentId), handoff: 'h' })
    await vi.advanceTimersByTimeAsync(0)

    expect(planFor(result.agentId as string).env.CLAUDE_CONFIG_DIR).toBe(dir)
  })

  it('carries the predecessor’s tags and subscriptions into its own registration', async () => {
    const agentId = await spawnAgent()
    const subscriptions = [{ selector: { all: true as const }, kinds: ['registered' as const] }]

    const result = await supervisor.teleport({
      subject: subject(agentId, { tags: ['cc-20'], subscriptions }),
      handoff: 'h',
    })
    await vi.advanceTimersByTimeAsync(0)

    const { env } = planFor(result.agentId as string)
    expect(env.AGENT_CHAT_TAGS).toBe('cc-20')
    expect(JSON.parse(env.AGENT_CHAT_SUBSCRIPTIONS ?? 'null')).toEqual(subscriptions)
  })

  // CC-1611: seats kept the pre-CC-1500 spawn-time opt-in by teleporting it forward, generation after generation.
  // Mutation caught: carrying `spawnedBy` subscriptions across a teleport again.
  it('does not carry a spawned-agents subscription, so the successor is not pushed its workers’ attaches', async () => {
    const agentId = await spawnAgent()
    const legacy = {
      selector: { spawnedBy: 'self' as const },
      kinds: ['agent_attached' as const, 'agent_exited' as const],
    }
    const tagged = { selector: { tag: 'cc-20' }, kinds: ['registered' as const] }

    const result = await supervisor.teleport({
      subject: subject(agentId, { subscriptions: [legacy, tagged] }),
      handoff: 'h',
    })
    await vi.advanceTimersByTimeAsync(0)
    const carried = JSON.parse(planFor(result.agentId as string).env.AGENT_CHAT_SUBSCRIPTIONS ?? '[]')
    const successor = fakeConn()
    core.registry.register(successor, {
      name: 'seat',
      workingOn: 'w',
      cwd: workspace(),
      pid: 1,
      subscriptions: carried,
    })
    core.registry.recordSpawn(successor, 'worker')

    expect(carried).toEqual([tagged])
    expect(core.registry.subscribersFor({ kind: 'agent_attached', subject: 'worker' })).toEqual([])
  })

  /**
   * The whole payoff: the plan and the MCP config are rebuilt now, so the
   * descendant's MCP subprocess execs the CURRENT cli entry and reads the
   * CURRENT instructions. A reused plan would teleport into the same stale build.
   */
  it('is launched from a freshly written plan with its own session id', async () => {
    const agentId = await spawnAgent()
    const before = planFor(agentId)

    const result = await supervisor.teleport({ subject: subject(agentId), handoff: 'h' })
    await vi.advanceTimersByTimeAsync(0)

    const after = planFor(result.agentId as string)
    expect(after.args).not.toEqual(before.args)
    expect(after.env.AGENT_CHAT_AGENT_ID).toBe(result.agentId)
    const sessionId = after.args[after.args.indexOf('--session-id') + 1]
    expect(sessionId).not.toBe(before.args[before.args.indexOf('--session-id') + 1])
  })
})

describe('a visible predecessor', () => {
  const visible = { surface: 'iterm-pane' as const }

  it('gets a countdown, and nothing happens until it elapses', async () => {
    const agentId = await spawnAgent(visible)

    const result = await supervisor.teleport({ subject: subject(agentId), handoff: 'h' })

    expect(result.countdownMs).toBe(COUNTDOWN_MS)
    expect(kinds()).toContain('agent_handoff')
    expect(kinds()).not.toContain('agent_stood_down')
    expect(killed).toEqual([])

    await vi.advanceTimersByTimeAsync(COUNTDOWN_MS)
    expect(kinds()).toContain('agent_stood_down')
    expect(killed[0]?.signal).toBe('SIGTERM')
  })

  it('tells the human how to stop it', async () => {
    const agentId = await spawnAgent(visible)
    await supervisor.teleport({ subject: subject(agentId), handoff: 'h' })

    const notice = core.events.humanQueue().find(item => item.text.includes('teleporting'))
    expect(notice?.text).toContain('agent-chat teleport abort scout')
  })

  /** The veto has to actually stop it, and leave the predecessor running. */
  it('is left alive when the human aborts', async () => {
    const agentId = await spawnAgent(visible)
    await supervisor.teleport({ subject: subject(agentId), handoff: 'h' })

    expect(supervisor.abortTeleport('scout').ok).toBe(true)
    await vi.advanceTimersByTimeAsync(COUNTDOWN_MS * 2)

    expect(kinds()).not.toContain('agent_stood_down')
    expect(kinds()).not.toContain('agent_retired')
    expect(killed).toEqual([])
    expect(core.agents.get(agentId)?.state).not.toBe('retired')
  })

  /**
   * Regression, found in the first live run rather than by a test: the abort was
   * appended as a `notice` targeted at the session, and the session never saw
   * it. Notices are not pushed, and `notice` is not an inbox kind either — so
   * the predecessor went on believing it was seconds from being shut down,
   * which is precisely the belief an abort exists to end.
   */
  it('tells the predecessor it survived, deliverably', async () => {
    const agentId = await spawnAgent(visible)
    // The agent's own registration, which is what makes it reachable at all —
    // the delivery under test goes to a live connection, not to a name.
    const conn = fakeConn()
    core.register(conn, { t: 'register', name: 'scout', workingOn: '', cwd: workspace(), pid: 1, agentId })
    await supervisor.teleport({ subject: subject(agentId), handoff: 'h' })

    supervisor.abortTeleport('scout')

    expect(delivered.map(d => d.text)).toContainEqual(expect.stringMatching(/aborted by the human/))
    core.drop(conn)
  })

  /**
   * Observed on the first successful live teleport and corrected: the descendant
   * opened as a new TAB, leaving the predecessor's pane behind at a dead shell
   * prompt and moving the work out of the split the human was watching. It takes
   * the pane its predecessor vacated instead — safe only because that pane
   * belongs to the caller and the caller is already gone.
   */
  it('lands in the pane its predecessor vacated, not beside it', async () => {
    const scripts: string[] = []
    supervisor.close()
    supervisor = new Supervisor(core, {
      countdownMs: COUNTDOWN_MS,
      surface: {
        platform: 'darwin',
        runAppleScript: async script => {
          if (script.includes('is running')) return 'true'
          scripts.push(script)
          return 'reused-pane-uuid'
        },
      },
    })
    const agentId = await spawnAgent(visible)

    await supervisor.teleport({ subject: subject(agentId, { anchor: 'w0t1p0:ANCHOR-UUID' }), handoff: 'h' })
    await vi.advanceTimersByTimeAsync(COUNTDOWN_MS + PANE_SETTLE_MS)

    const launch = scripts[scripts.length - 1] ?? ''
    expect(launch).toContain('tell anchorSession to write text')
    // CC-191: only the short relaunch path is typed, never the run-agent line.
    expect(launch).not.toContain('run-agent')
    // Anchored on the AppleScript verbs themselves, not a bare substring: a
    // checkout path containing "split" (e.g. a worktree named "*-split-*")
    // would otherwise leak into the embedded command and fail this on an
    // unrelated basis.
    expect(launch).not.toMatch(/create tab with default profile/)
    expect(launch).not.toMatch(/split (horizontally|vertically) with default profile/)
  })

  /** CC-191: nothing awaits a successor's attach, so a typed relaunch that died must reach the human. */
  it('tells the human when the successor never started in the reused pane', async () => {
    supervisor.close()
    supervisor = new Supervisor(core, {
      countdownMs: COUNTDOWN_MS,
      launcherRunning: async () => false,
      surface: {
        platform: 'darwin',
        launchCheck: { deadlineMs: 1_000, pollMs: 100 },
        probeProcesses: async () => ['-zsh'],
        runAppleScript: async script => {
          if (script.includes('is running')) return 'true'
          if (script.includes('return tty of s')) return '/dev/ttys042'
          if (script.includes('return contents of s')) return 'zsh: command not found: sa/relaunch'
          return 'reused-pane-uuid'
        },
      },
    })
    const agentId = await spawnAgent(visible)
    stopAutoAttach()

    await supervisor.teleport({ subject: subject(agentId, { anchor: 'w0t1p0:ANCHOR-UUID' }), handoff: 'h' })
    await vi.advanceTimersByTimeAsync(COUNTDOWN_MS + PANE_SETTLE_MS + 1_500 + RELAUNCH_RETRY_MS + 1_500)

    const notice = core.events
      .humanQueue()
      .find(item => item.text.includes('successor was still not running after one retry'))
    expect(notice?.text).toContain('command not found: sa/relaunch')
    expect(readBrokerLog()).toContain('"event":"teleport_relaunch_retry"')
  })

  /** CC-194: the successor can attach after the launch check fires and before the report runs. */
  it('stays quiet when the successor attaches between the launch check and the report', async () => {
    const fail = controlLaunchFailed()
    const agentId = await spawnAgent(visible)
    stopAutoAttach()

    const result = await supervisor.teleport({
      subject: subject(agentId, { anchor: 'w0t1p0:ANCHOR-UUID' }),
      handoff: 'h',
    })
    await vi.advanceTimersByTimeAsync(COUNTDOWN_MS + PANE_SETTLE_MS)
    fail('run-agent never started')
    core.append({ kind: 'agent_attached', actor: 'scout', ref: result.agentId as string })
    await vi.advanceTimersByTimeAsync(0)

    expect(core.events.humanQueue().filter(item => item.text.includes('successor'))).toEqual([])
    expect(readBrokerLog()).not.toContain('"event":"teleport_failed"')
  })

  it('logs instead of leaking a rejection when the dead-successor notice cannot be appended', async () => {
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => unhandled.push(reason)
    process.on('unhandledRejection', onUnhandled)
    try {
      const fail = controlLaunchFailed()
      const agentId = await spawnAgent(visible)
      stopAutoAttach()
      const append = core.append.bind(core)
      vi.spyOn(core, 'append').mockImplementation(input => {
        if (input.kind === 'notice' && input.body?.includes('successor')) throw new Error('disk full')
        return append(input)
      })

      await supervisor.teleport({ subject: subject(agentId, { anchor: 'w0t1p0:ANCHOR-UUID' }), handoff: 'h' })
      await vi.advanceTimersByTimeAsync(COUNTDOWN_MS + PANE_SETTLE_MS)
      fail('run-agent never started')
      await vi.advanceTimersByTimeAsync(RELAUNCH_RETRY_MS)
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }

    expect(unhandled).toEqual([])
    expect(readBrokerLog()).toContain('"event":"teleport_failed_report_error"')
  })

  it('logs instead of leaking a rejection when a spawn attach check throws', async () => {
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => unhandled.push(reason)
    process.on('unhandledRejection', onUnhandled)
    let spawning: Promise<unknown>
    try {
      const fail = controlLaunchFailed()
      stopAutoAttach()

      spawning = supervisor.spawn({
        name: 'scout',
        profile: 'explorer',
        brief: 'read the log',
        requestedBy: 'human',
        cwd: workspace(),
        isolation: 'none',
        surface: 'iterm-tab',
      })
      await vi.advanceTimersByTimeAsync(0)
      vi.spyOn(core.events, 'agentEvents').mockImplementation(() => {
        throw new Error('db locked')
      })
      fail('run-agent never started')
      await vi.advanceTimersByTimeAsync(0)
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
    vi.restoreAllMocks()
    await vi.advanceTimersByTimeAsync(120_000)
    await spawning

    expect(unhandled).toEqual([])
    expect(readBrokerLog()).toContain('"event":"launch_failed_watch_error"')
  })

  it('cannot be aborted once the countdown has already run out', async () => {
    const agentId = await spawnAgent(visible)
    await supervisor.teleport({ subject: subject(agentId), handoff: 'h' })
    await vi.advanceTimersByTimeAsync(COUNTDOWN_MS)

    expect(supervisor.abortTeleport('scout').ok).toBe(false)
  })

  it('refuses a second teleport while one is counting down', async () => {
    const agentId = await spawnAgent(visible)
    await supervisor.teleport({ subject: subject(agentId), handoff: 'h' })

    const again = await supervisor.teleport({ subject: subject(agentId), handoff: 'h2' })
    expect(again.reason).toMatch(/already teleporting/)
  })
})

/** CC-1358: one `teleport_refused` line per refusal, with the stage that turned the request away. */
describe('every refusal is logged with its stage (CC-1358)', () => {
  it('logs a preflight line for a session that reported no pid', async () => {
    const agentId = await spawnAgent()
    const { hostPid: _omitted, ...noPid } = subject(agentId)

    await supervisor.teleport({ subject: noPid, handoff: 'h' })

    expect(refusals()).toEqual([expect.objectContaining({ name: 'scout', stage: 'preflight' })])
  })

  it('logs a preflight line for a caller that reported no host, once', async () => {
    const agentId = await spawnAgent()
    const { host: _omitted, ...noHost } = subject(agentId)

    await supervisor.teleport({ subject: noHost, handoff: 'h' })

    expect(refusals()).toEqual([expect.objectContaining({ name: 'scout', stage: 'preflight' })])
  })

  it('logs an identity line for a subject the broker has no identity for', async () => {
    await supervisor.teleport({ subject: subject('no-such-agent'), handoff: 'h' })

    expect(refusals()).toEqual([expect.objectContaining({ name: 'scout', stage: 'identity' })])
  })

  it('logs a config line for a worker that asks for Remote Control', async () => {
    const agentId = await spawnAgent({ surface: 'iterm-pane' })

    await supervisor.teleport({ subject: subject(agentId), handoff: 'h', remoteControl: true })

    expect(refusals()).toEqual([expect.objectContaining({ name: 'scout', stage: 'config' })])
  })
})

describe('a successor that does not start (CC-402)', () => {
  const visible = { surface: 'iterm-pane' as const }
  const anchored = (agentId: string) => ({
    subject: subject(agentId, { anchor: 'w0t1p0:ANCHOR-UUID' }),
    handoff: 'h',
  })
  let journal: JournalEntry[]
  let typed: string[]
  let split: string[]
  let closed: string[]
  /** What the run-agent probe answers before a retry. */
  let launcherUp: boolean | undefined
  /** iTerm answers "not running" to this many probes, as it did after launchservicesd restarted under memory pressure. */
  let itermDownFor: number
  let memory: MemoryReading
  let limits: MachineLimits

  beforeEach(() => {
    supervisor.close()
    journal = []
    typed = []
    split = []
    closed = []
    launcherUp = false
    itermDownFor = 0
    memory = { freePercent: 60 }
    limits = {
      headlessAgents: 10,
      memoryFreePercent: 15,
      cpuPressurePercent: 40,
      headroom: SPAWN_HEADROOM_LIMITS,
    }
    supervisor = new Supervisor(core, {
      countdownMs: COUNTDOWN_MS,
      seatJournal: entry => journal.push(entry),
      launcherRunning: async () => launcherUp,
      machineGuard: {
        readMemoryFree: () => memory,
        readCpuPressure: () => null,
        readHeadroom: () => CLEAR_HEADROOM,
        limits: () => limits,
      },
      surface: {
        platform: 'darwin',
        spawn: () => ({ pid: 4242, unref: () => undefined, once: () => undefined }),
        runAppleScript: async script => {
          if (script.includes('is running')) {
            if (itermDownFor === 0) return 'true'
            itermDownFor -= 1
            return 'false'
          }
          if (script.includes('write text')) typed.push(script)
          if (script.includes('to close')) closed.push(script)
          if (/split (horizontally|vertically) with default profile/.test(script)) split.push(script)
          return 'reused-pane-uuid'
        },
      },
    })
  })

  /** The first launch's check reports run-agent absent; later launches pass theirs. */
  function failFirstLaunchCheck(): () => number {
    const launchOn = (supervisor as unknown as { launchOn: (...a: unknown[]) => Promise<object> }).launchOn
    let launches = 0
    vi.spyOn(supervisor as unknown as { launchOn: typeof launchOn }, 'launchOn').mockImplementation(
      async (...args: unknown[]) => {
        const handle = await launchOn.apply(supervisor, args)
        launches += 1
        return launches === 1
          ? { ...handle, launchFailed: Promise.resolve('run-agent never started') }
          : handle
      },
    )
    return () => launches
  }

  const failedLines = (): JournalEntry[] => journal.filter(entry => entry.event === 'teleport-failed')
  const successorNotices = () => core.events.humanQueue().filter(item => item.text.includes('successor'))

  it('retries a relaunch iTerm refused, and the retry starts the successor', async () => {
    const agentId = await spawnAgent(visible)
    stopAutoAttach()
    itermDownFor = 1

    await supervisor.teleport(anchored(agentId))
    await vi.advanceTimersByTimeAsync(COUNTDOWN_MS + PANE_SETTLE_MS + RELAUNCH_RETRY_MS + 1_000)

    expect(typed).toHaveLength(1)
    expect(readBrokerLog()).toContain('"event":"teleport_relaunch_retry"')
    expect(readBrokerLog()).toContain('"event":"teleport_completed"')
    expect(readBrokerLog()).not.toContain('"event":"teleport_failed"')
    expect(successorNotices()).toEqual([])
    expect(failedLines()).toEqual([])
  })

  /** The surface each launch asked for; `failHeadless` makes a headless launch throw as well. */
  function recordSurfaces(failHeadless = false): string[] {
    const launchOn = (supervisor as unknown as { launchOn: (...a: unknown[]) => Promise<object> }).launchOn
    const surfaces: string[] = []
    vi.spyOn(supervisor as unknown as { launchOn: typeof launchOn }, 'launchOn').mockImplementation(
      async (...args: unknown[]) => {
        surfaces.push(args[0] as string)
        if (failHeadless && args[0] === 'headless') throw new Error('spawn claude ENOENT')
        return launchOn.apply(supervisor, args)
      },
    )
    return surfaces
  }

  const headlessNotices = () => successorNotices().filter(item => item.text.includes('started headless'))

  it('starts the successor headless under its recorded session when iTerm refuses the launch and the retry (CC-1372)', async () => {
    const agentId = await spawnAgent(visible)
    stopAutoAttach()
    itermDownFor = 2
    const surfaces = recordSurfaces()

    const result = await supervisor.teleport(anchored(agentId))
    await vi.advanceTimersByTimeAsync(COUNTDOWN_MS + PANE_SETTLE_MS + RELAUNCH_RETRY_MS + 1_000)

    const successorId = result.agentId as string
    expect(surfaces).toEqual(['iterm-pane', 'iterm-pane', 'headless'])
    expect(
      successorNotices().filter(item => item.text.includes('still not running after one retry')),
    ).toEqual([])
    const notices = headlessNotices()
    expect(notices).toHaveLength(1)
    expect(notices[0]?.text).toContain('iterm-pane (iTerm2 is not running')
    expect(notices[0]?.text).toContain('agent-chat agent surface scout')
    expect(failedLines()).toEqual([])
    expect(readBrokerLog()).toContain('"event":"teleport_relaunch_headless"')
    expect(readBrokerLog()).toContain('"event":"teleport_completed"')
    expect(readBrokerLog()).not.toContain('"event":"teleport_failed"')
    expect(planFor(successorId).surface).toBe('headless')
    const { args } = planFor(successorId)
    expect(args[args.indexOf('--session-id') + 1]).toBe(spawnRowFor(successorId)?.meta?.session_id)
    expect(supervisor.liveIds()).toContain(successorId)
  })

  it('records the fallback successor as headless, so the command its notice names can surface it', async () => {
    const agentId = await spawnAgent(visible)
    stopAutoAttach()
    itermDownFor = 2
    const surfaces = recordSurfaces()
    await supervisor.teleport(anchored(agentId))
    await vi.advanceTimersByTimeAsync(COUNTDOWN_MS + PANE_SETTLE_MS + RELAUNCH_RETRY_MS + 1_000)

    const switched = await supervisor.switchSurface({
      name: 'scout',
      to: 'interactive',
      requestedBy: 'human',
    })

    expect(switched.ok).toBe(true)
    expect(surfaces).toEqual(['iterm-pane', 'iterm-pane', 'headless', 'iterm-tab'])
  })

  it('tells the human and the seat log once when the headless fallback fails too', async () => {
    const agentId = await spawnAgent(visible)
    stopAutoAttach()
    itermDownFor = 2
    const surfaces = recordSurfaces(true)

    const result = await supervisor.teleport(anchored(agentId))
    await vi.advanceTimersByTimeAsync(COUNTDOWN_MS + PANE_SETTLE_MS + RELAUNCH_RETRY_MS + 1_000)

    expect(surfaces).toEqual(['iterm-pane', 'iterm-pane', 'headless'])
    expect(typed).toEqual([])
    const notices = successorNotices()
    expect(notices).toHaveLength(1)
    expect(notices[0]?.text).toContain('still not running after one retry: spawn claude ENOENT')
    expect(notices[0]?.text).toContain(`${result.agentId as string}/relaunch`)
    expect(planFor(result.agentId as string).surface).toBe('iterm-pane')
    expect(headlessNotices()).toEqual([])
    expect(failedLines()).toEqual([{ event: 'teleport-failed', agent: 'scout' }])
    expect(readBrokerLog().match(/"event":"teleport_failed"/g)).toHaveLength(1)
  })

  /** iTerm refuses the launch and its retry, then `guard` sets the machine reading the fallback sees. */
  async function teleportPastITerm(guard: () => void): Promise<{ successorId: string; surfaces: string[] }> {
    const agentId = await spawnAgent(visible)
    stopAutoAttach()
    itermDownFor = 2
    const surfaces = recordSurfaces()
    guard()
    const result = await supervisor.teleport(anchored(agentId))
    await vi.advanceTimersByTimeAsync(COUNTDOWN_MS + PANE_SETTLE_MS + RELAUNCH_RETRY_MS + 1_000)
    return { successorId: result.agentId as string, surfaces }
  }

  function expectRefusedHeadless(
    successorId: string,
    surfaces: string[],
    guardText: string,
    code: string,
  ): void {
    expect(surfaces).toEqual(['iterm-pane', 'iterm-pane'])
    const notices = successorNotices()
    expect(notices).toHaveLength(1)
    expect(notices[0]?.text).toContain('still not running after one retry')
    expect(notices[0]?.text).toContain(guardText)
    expect(headlessNotices()).toEqual([])
    expect(failedLines()).toEqual([{ event: 'teleport-failed', agent: 'scout' }])
    expect(readBrokerLog()).toMatch(new RegExp(`"event":"teleport_headless_refused".*"code":"${code}"`))
    expect(planFor(successorId).surface).toBe('iterm-pane')
  }

  it('keeps the lost-teleport notice when the machine is at its headless-agent total (CC-1377)', async () => {
    const { successorId, surfaces } = await teleportPastITerm(() => {
      limits = { ...limits, headlessAgents: 0 }
    })

    expectRefusedHeadless(successorId, surfaces, 'live headless agents', 'machine_headless_limit')
  })

  it('keeps the lost-teleport notice when memory is below the floor (CC-1377)', async () => {
    const { successorId, surfaces } = await teleportPastITerm(() => {
      memory = { freePercent: 5 }
    })

    expectRefusedHeadless(successorId, surfaces, 'memory 5% free', 'machine_memory_floor')
  })

  it('falls back when one headless slot remains, since the successor is not yet counted (CC-1377)', async () => {
    const { surfaces } = await teleportPastITerm(() => {
      limits = { ...limits, headlessAgents: 1 }
    })

    expect(surfaces).toEqual(['iterm-pane', 'iterm-pane', 'headless'])
    expect(headlessNotices()).toHaveLength(1)
    expect(readBrokerLog()).not.toContain('"event":"teleport_headless_refused"')
  })

  it('does not fall back to headless when run-agent appeared during the retry', async () => {
    const agentId = await spawnAgent(visible)
    stopAutoAttach()
    itermDownFor = 2
    const launchOn = (supervisor as unknown as { launchOn: (...a: unknown[]) => Promise<object> }).launchOn
    const surfaces: string[] = []
    vi.spyOn(supervisor as unknown as { launchOn: typeof launchOn }, 'launchOn').mockImplementation(
      async (...args: unknown[]) => {
        surfaces.push(args[0] as string)
        if (surfaces.length === 2) launcherUp = true
        return launchOn.apply(supervisor, args)
      },
    )

    await supervisor.teleport(anchored(agentId))
    await vi.advanceTimersByTimeAsync(COUNTDOWN_MS + PANE_SETTLE_MS + RELAUNCH_RETRY_MS + 1_000)

    expect(surfaces).toEqual(['iterm-pane', 'iterm-pane'])
    expect(readBrokerLog()).toContain('"event":"teleport_relaunch_skipped"')
    expect(headlessNotices()).toEqual([])
  })

  it('retries once when the launch check finds the successor not running, and that retry starts it', async () => {
    const agentId = await spawnAgent(visible)
    stopAutoAttach()
    const launches = failFirstLaunchCheck()

    await supervisor.teleport(anchored(agentId))
    await vi.advanceTimersByTimeAsync(COUNTDOWN_MS + PANE_SETTLE_MS + RELAUNCH_RETRY_MS + 1_000)

    expect(launches()).toBe(2)
    expect(typed).toHaveLength(2)
    expect(readBrokerLog()).toContain('"event":"teleport_relaunch_retry"')
    expect(readBrokerLog()).not.toContain('"event":"teleport_failed"')
    expect(successorNotices()).toEqual([])
    expect(failedLines()).toEqual([])
  })

  it('does not launch again when run-agent appeared after the launch check, before it registered', async () => {
    const agentId = await spawnAgent(visible)
    stopAutoAttach()
    const launches = failFirstLaunchCheck()
    launcherUp = true

    await supervisor.teleport(anchored(agentId))
    await vi.advanceTimersByTimeAsync(COUNTDOWN_MS + PANE_SETTLE_MS + RELAUNCH_RETRY_MS + 1_000)

    expect(launches()).toBe(1)
    expect(typed).toHaveLength(1)
    expect(readBrokerLog()).toContain('"event":"teleport_relaunch_skipped"')
    expect(successorNotices()).toEqual([])
  })

  it('tells the human rather than launching again when the process table cannot be read', async () => {
    const agentId = await spawnAgent(visible)
    stopAutoAttach()
    const launches = failFirstLaunchCheck()
    launcherUp = undefined

    await supervisor.teleport(anchored(agentId))
    await vi.advanceTimersByTimeAsync(COUNTDOWN_MS + PANE_SETTLE_MS + RELAUNCH_RETRY_MS + 1_000)

    expect(launches()).toBe(1)
    expect(successorNotices()[0]?.text).toContain('cannot be ruled out')
    expect(failedLines()).toEqual([{ event: 'teleport-failed', agent: 'scout' }])
  })

  /** The first launch throws, as an osascript that timed out after typing would. */
  function throwFirstLaunch(): () => number {
    const spy = vi
      .spyOn(supervisor as unknown as { launchOn: () => Promise<object> }, 'launchOn')
      .mockRejectedValueOnce(new Error('Command failed: osascript timed out'))
    return () => spy.mock.calls.length
  }

  it('tracks a successor whose first launch threw while its run-agent was already running', async () => {
    const agentId = await spawnAgent(visible)
    stopAutoAttach()
    const launches = throwFirstLaunch()
    launcherUp = true

    const result = await supervisor.teleport(anchored(agentId))
    await vi.advanceTimersByTimeAsync(COUNTDOWN_MS + PANE_SETTLE_MS + RELAUNCH_RETRY_MS + 1_000)

    const successorId = result.agentId as string
    expect(launches()).toBe(1)
    expect(supervisor.liveIds()).toContain(successorId)
    expect(readRuntimeState(successorId)).toBeDefined()
    expect(readBrokerLog()).toContain('"event":"teleport_relaunch_skipped"')
    expect(readBrokerLog()).toContain('"event":"agent_teleported"')
    expect(readBrokerLog()).toContain('"event":"teleport_completed"')
    expect(readBrokerLog()).not.toContain('"event":"teleport_failed"')
    expect(successorNotices()).toEqual([])
  })

  it('tracks a successor that attached during the pause before its retry', async () => {
    const agentId = await spawnAgent(visible)
    stopAutoAttach()
    const launches = throwFirstLaunch()

    const result = await supervisor.teleport(anchored(agentId))
    await vi.advanceTimersByTimeAsync(COUNTDOWN_MS + PANE_SETTLE_MS + 1_000)
    const successorId = result.agentId as string
    expect(launches()).toBe(1)
    core.register(fakeConn(), {
      t: 'register',
      name: 'scout',
      workingOn: 'w',
      cwd: '/tmp',
      pid: 2,
      agentId: successorId,
    })
    await vi.advanceTimersByTimeAsync(RELAUNCH_RETRY_MS)

    expect(launches()).toBe(1)
    expect(supervisor.liveIds()).toContain(successorId)
    expect(readBrokerLog()).toContain('"event":"teleport_completed"')
    expect(readBrokerLog()).not.toContain('"event":"teleport_failed"')
  })

  it('tells the human and tracks nothing when the first launch threw and the process table cannot be read', async () => {
    const agentId = await spawnAgent(visible)
    stopAutoAttach()
    const launches = throwFirstLaunch()
    launcherUp = undefined

    const result = await supervisor.teleport(anchored(agentId))
    await vi.advanceTimersByTimeAsync(COUNTDOWN_MS + PANE_SETTLE_MS + RELAUNCH_RETRY_MS + 1_000)

    expect(launches()).toBe(1)
    const notices = successorNotices()
    expect(notices).toHaveLength(1)
    expect(notices[0]?.text).toContain('cannot be ruled out')
    expect(supervisor.liveIds()).not.toContain(result.agentId as string)
    expect(failedLines()).toEqual([{ event: 'teleport-failed', agent: 'scout' }])
  })

  it('retire closes the reused pane of a successor whose first launch threw', async () => {
    const agentId = await spawnAgent(visible)
    stopAutoAttach()
    throwFirstLaunch()
    launcherUp = true
    await supervisor.teleport(anchored(agentId))
    await vi.advanceTimersByTimeAsync(COUNTDOWN_MS + PANE_SETTLE_MS + RELAUNCH_RETRY_MS + 1_000)
    closed = []

    await supervisor.retire('scout', true)

    expect(closed).toHaveLength(1)
    expect(closed[0]).toContain('reused-pane-uuid')
  })

  it('never closes the anchor pane for a skipped-retry successor opened beside it', async () => {
    const agentId = await spawnAgent(visible)
    stopAutoAttach()
    exitDelayMs = Number.POSITIVE_INFINITY
    throwFirstLaunch()
    launcherUp = true
    await supervisor.teleport(anchored(agentId))
    await vi.advanceTimersByTimeAsync(COUNTDOWN_MS + PANE_EXIT_TIMEOUT_MS + RELAUNCH_RETRY_MS + 1_000)
    closed = []

    await supervisor.retire('scout', true)

    expect(closed).toEqual([])
  })

  it('opens beside a pane the predecessor still holds, and its retry does not type into it either', async () => {
    const agentId = await spawnAgent(visible)
    stopAutoAttach()
    const launches = failFirstLaunchCheck()
    exitDelayMs = Number.POSITIVE_INFINITY

    await supervisor.teleport(anchored(agentId))
    await vi.advanceTimersByTimeAsync(COUNTDOWN_MS + PANE_EXIT_TIMEOUT_MS + RELAUNCH_RETRY_MS + 1_000)

    expect(readBrokerLog()).toContain('"event":"teleport_pane_held"')
    expect(launches()).toBe(2)
    expect(typed).toEqual([])
    expect(split).toHaveLength(2)
  })
})

describe('a reused pane whose predecessor is slow to exit (CC-402)', () => {
  it('types the relaunch only after the old process has exited, and the successor starts', async () => {
    const typedAt: number[] = []
    supervisor.close()
    supervisor = new Supervisor(core, {
      countdownMs: COUNTDOWN_MS,
      launcherRunning: async () => false,
      surface: {
        platform: 'darwin',
        runAppleScript: async script => {
          if (script.includes('is running')) return 'true'
          if (script.includes('write text')) typedAt.push(Date.now())
          return 'reused-pane-uuid'
        },
      },
    })
    const agentId = await spawnAgent({ surface: 'iterm-pane' })
    exitDelayMs = 1_500

    await supervisor.teleport({ subject: subject(agentId, { anchor: 'w0t1p0:ANCHOR-UUID' }), handoff: 'h' })
    await vi.advanceTimersByTimeAsync(COUNTDOWN_MS + exitDelayMs + PANE_SETTLE_MS + 500)

    const exitedAt = (signalledAt.get(9999) ?? 0) + exitDelayMs
    expect(typedAt).toHaveLength(1)
    expect(typedAt[0]).toBeGreaterThanOrEqual(exitedAt + PANE_SETTLE_MS)
    expect(readBrokerLog()).toContain('"event":"teleport_completed"')
  })
})

describe('an ordinary human-started session', () => {
  /**
   * D3, and the case that motivated the feature: the incident in §1 was three
   * ordinary sessions that could not pick up their own fix. An adopted identity
   * has no profile, no launch plan and no isolation, so the descendant inherits
   * the HARNESS's configuration — no --model and no --allowed-tools — rather
   * than this code inventing a posture and calling it continuity.
   */
  it('teleports, and its descendant inherits the harness configuration', async () => {
    const cwd = workspace()
    const agentId = adoptSession('cc27', cwd)

    const result = await supervisor.teleport({
      subject: subject(agentId, { name: 'cc27', cwd }),
      handoff: 'what I was mid-way through',
    })
    await vi.advanceTimersByTimeAsync(COUNTDOWN_MS)

    expect(result.ok).toBe(true)
    const plan = planFor(result.agentId as string)
    expect(plan.args).not.toContain('--allowed-tools')
    expect(plan.args).not.toContain('--model')
    expect(plan.cwd).toBe(cwd)
    // Visible, and in the human's own window: an ordinary session lives in a
    // terminal, and a headless successor could never answer a prompt.
    expect(plan.surface).toBe('iterm-tab')
  })

  it('takes no agent slot, because the session it continues never held one', async () => {
    const semaphore = new Semaphore(1)
    supervisor.close()
    makeSupervisor(semaphore)
    const cwd = workspace()
    const agentId = adoptSession('cc27', cwd)

    await supervisor.teleport({ subject: subject(agentId, { name: 'cc27', cwd }), handoff: 'h' })
    await vi.advanceTimersByTimeAsync(COUNTDOWN_MS)

    expect(semaphore.inUse).toBe(0)
  })

  it('succeeds itself onto a different model when it asks for one', async () => {
    const cwd = workspace()
    const agentId = adoptSession('cc27', cwd)

    const result = await supervisor.teleport({
      subject: subject(agentId, { name: 'cc27', cwd }),
      handoff: 'h',
      model: 'claude-sonnet-5',
    })
    await vi.advanceTimersByTimeAsync(COUNTDOWN_MS)

    const { args } = planFor(result.agentId as string)
    expect(args[args.indexOf('--model') + 1]).toBe('claude-sonnet-5')
  })
})

/** CC-1791: a launch runs on the latest model of its class unless the profile pins one. */
describe('the model a spawn or teleport launches on', () => {
  const modelOf = (agentId: string): string | undefined => {
    const { args } = planFor(agentId)
    return args[args.indexOf('--model') + 1]
  }
  const raises = (): string[] =>
    readBrokerLog()
      .split('\n')
      .filter(line => line.includes('"model_raised"'))
      .map(line => (JSON.parse(line) as { message: string }).message)
  const spawnLead = (over: Record<string, unknown>): Promise<string> =>
    spawnAgent({ profile: installCoordinatorProfile(over), surface: 'headless' })
  async function succeed(agentId: string, over: Record<string, unknown> = {}): Promise<string> {
    const result = await supervisor.teleport({ subject: subject(agentId, over), handoff: 'h' })
    await vi.advanceTimersByTimeAsync(COUNTDOWN_MS)
    expect(result.ok).toBe(true)
    return result.agentId as string
  }

  it('raises an older full ID on spawn, records it, and logs the raise once', async () => {
    const agentId = await spawnLead({ model: 'claude-opus-5-5' })

    expect(modelOf(agentId)).toBe('claude-opus-5-6')
    expect(spawnRowFor(agentId)?.meta.model).toBe('claude-opus-5-6')
    expect(raises()).toEqual(['model claude-opus-5-5 -> claude-opus-5-6 (latest of class)'])
  })

  it('leaves an alias alone', async () => {
    const agentId = await spawnLead({ model: 'opus' })

    expect(modelOf(agentId)).toBe('opus')
    expect(raises()).toEqual([])
  })

  it('keeps a pinned model across a spawn and its teleport', async () => {
    const agentId = await spawnLead({ model: 'claude-opus-5-5', modelPinned: true })
    const successor = await succeed(agentId)

    expect(modelOf(agentId)).toBe('claude-opus-5-5')
    expect(modelOf(successor)).toBe('claude-opus-5-5')
    expect(raises()).toEqual([])
  })

  it('raises the profile model again on the teleport successor', async () => {
    const successor = await succeed(await spawnLead({ model: 'claude-opus-5-5' }))

    expect(modelOf(successor)).toBe('claude-opus-5-6')
    expect(spawnRowFor(successor)?.meta.model).toBe('claude-opus-5-6')
  })

  it('launches the newest opus for a teleport carrying --model claude-opus-5-5', async () => {
    supervisor.close()
    makeSupervisor(undefined, () => 'claude --model claude-opus-5-5')
    const cwd = workspace()
    const agentId = adoptSession('cc27', cwd)

    const successor = await succeed(agentId, { name: 'cc27', cwd })

    expect(modelOf(successor)).toBe('claude-opus-5-6')
    expect(spawnRowFor(successor)?.meta.model).toBe('claude-opus-5-6')
    expect(raises()).toEqual(['model claude-opus-5-5 -> claude-opus-5-6 (latest of class)'])
  })

  it('raises the model an adopted session was observed on', async () => {
    const cwd = workspace()
    const configDir = workspace()
    const agentId = adoptSession('cc27', cwd)
    const transcript = transcriptPath(cwd, 'session-uuid-1', configDir)
    fs.mkdirSync(path.dirname(transcript), { recursive: true })
    const turn = { type: 'assistant', message: { role: 'assistant', model: 'claude-sonnet-5-5' } }
    fs.writeFileSync(transcript, `${JSON.stringify(turn)}\n`)

    const successor = await succeed(agentId, { name: 'cc27', cwd, configDir })

    expect(modelOf(successor)).toBe('claude-sonnet-5-6')
  })

  /** An adopted session teleported onto an explicit model, and its successor's transcript path. */
  async function teleportedOnto(model: string) {
    const cwd = workspace()
    const over = { name: 'cc27', cwd, configDir: workspace() }
    const requested = { subject: subject(adoptSession('cc27', cwd), over), handoff: 'h', model }
    const { agentId } = await supervisor.teleport(requested)
    await vi.advanceTimersByTimeAsync(COUNTDOWN_MS)
    const successor = core.agents.get(agentId as string)!
    const transcript = transcriptPath(successor.cwd, successor.sessionId, successor.configDir)
    fs.mkdirSync(path.dirname(transcript), { recursive: true })
    return { agentId: successor.agentId, over, transcript }
  }
  const turnOn = (model: string): string =>
    `${JSON.stringify({ type: 'assistant', message: { role: 'assistant', model } })}\n`

  it.each([
    ['keeps the explicit older model', 'claude-opus-5-5', 'claude-opus-5-5[1m]'],
    ['follows a switch to another model', 'claude-sonnet-5-6', 'claude-sonnet-5-6'],
  ])('%s when the successor of an adopted teleport resumes', async (_scenario, observed, launched) => {
    const { agentId, transcript } = await teleportedOnto('claude-opus-5-5[1m]')
    expect(modelOf(agentId)).toBe('claude-opus-5-5[1m]')
    fs.writeFileSync(transcript, turnOn(observed))
    const exit = (supervisor as unknown as { recordExit: (id: string, o: unknown) => Promise<void> })
      .recordExit
    await exit.call(supervisor, agentId, { code: 0, signal: null })
    fs.rmSync(planPath(agentId))

    const resumed = await supervisor.resume('cc27', { surface: 'headless' })

    expect(resumed).toMatchObject({ ok: true, agentId })
    expect(modelOf(agentId)).toBe(launched)
    expect(raises()).toEqual([])
  })

  it.each([
    ['keeps the pin while a remote session reports it', 'claude-opus-5-5', 'claude-opus-5-5', true],
    ['follows the model a remote session reports', 'claude-sonnet-5-6', 'claude-sonnet-5-6', undefined],
    ['keeps the pin when a remote session reports nothing', undefined, 'claude-opus-5-5', true],
  ])('%s', async (_scenario, reported, launched, pinned) => {
    const { agentId, over } = await teleportedOnto('claude-opus-5-5')
    await supervisor.teleport({
      subject: subject(agentId, { ...over, host: 'caller-host' }),
      handoff: 'h',
      launchSeen: { channels: [], ...(reported === undefined ? {} : { model: reported }) },
    })
    const plan = supervisor.teleportPlan(agentId)
    await vi.advanceTimersByTimeAsync(COUNTDOWN_MS)

    const launch = (await plan).launch
    expect(launch?.profile.model).toBe(launched)
    expect(launch?.profile.modelPinned).toBe(pinned)
  })

  it.each([
    ['keeps an explicit model across a second teleport', 'claude-opus-5-5', 'claude-opus-5-5[1m]'],
    ['drops the pin once the session has switched model', 'claude-sonnet-5-5', 'claude-sonnet-5-6'],
  ])('%s', async (_scenario, observed, launched) => {
    const { agentId, over, transcript } = await teleportedOnto('claude-opus-5-5[1m]')
    fs.writeFileSync(transcript, turnOn(observed))

    expect(modelOf(await succeed(agentId, over))).toBe(launched)
  })
})

/**
 * CC-881: a session on another host (the broker forwarded over a socket) cannot be ended or
 * relaunched from here, so the broker hands its relaunch plan back for the caller to execute.
 */
describe('a session on another host', () => {
  async function teleportRemote() {
    const cwd = workspace()
    const agentId = adoptSession('cc27', cwd)
    const result = await supervisor.teleport({
      subject: subject(agentId, { name: 'cc27', cwd, host: 'caller-host' }),
      handoff: 'what I was mid-way through',
    })
    return { agentId, cwd, result, plan: supervisor.teleportPlan(agentId) }
  }

  const launched = (agentId: string, successor: string, ok = true) =>
    supervisor.teleportLaunched(agentId, { successor, ok })

  it('gets a host-neutral launch spec back, and the broker launches and signals nothing', async () => {
    const { result, plan } = await teleportRemote()
    await vi.advanceTimersByTimeAsync(COUNTDOWN_MS)

    const reply = await plan
    expect(result).toMatchObject({ ok: true, remote: true, countdownMs: COUNTDOWN_MS })
    expect(reply.ok).toBe(true)
    expect(reply.launch?.agentId).toBe(result.agentId)
    expect(reply.launch?.brief).toContain('what I was mid-way through')
    expect(reply.launch?.surface).toBe('iterm-tab')
    // Nothing that names this host: no home, no node, no CLI entry, no env.
    const wire = JSON.stringify(reply.launch)
    expect(wire).not.toContain(process.env.AGENT_CHAT_HOME as string)
    expect(wire).not.toContain(process.execPath)
    expect(reply.launch?.profile).not.toHaveProperty('env')
    expect(reply.launch?.profile).not.toHaveProperty('mcpServers')
    expect(killed).toEqual([])
    expect(fs.existsSync(planPath(result.agentId as string))).toBe(false)
    expect(spawnRowFor(result.agentId as string)).toBeDefined()
  })

  it('retires the predecessor once its host reports the successor launched', async () => {
    const { agentId, result, plan } = await teleportRemote()
    await vi.advanceTimersByTimeAsync(COUNTDOWN_MS)
    await plan

    expect(launched(agentId, result.agentId as string)).toEqual({ ok: true })
    await vi.advanceTimersByTimeAsync(0)

    expect(rowsFor(agentId).map(r => r.kind)).toContain('agent_retired')
    expect(killed).toEqual([])
  })

  it('releases the successor and leaves the predecessor live when its host fails to launch', async () => {
    const { agentId, result, plan } = await teleportRemote()
    await vi.advanceTimersByTimeAsync(COUNTDOWN_MS)
    await plan

    supervisor.teleportLaunched(agentId, {
      successor: result.agentId as string,
      ok: false,
      reason: 'iTerm is not running',
    })
    await vi.advanceTimersByTimeAsync(0)

    expect(rowsFor(agentId).map(r => r.kind)).not.toContain('agent_retired')
    expect(rowsFor(result.agentId as string).map(r => r.kind)).toContain('agent_retired')
    const told = core.events.inboxFor('cc27', 5).map(r => r.text)
    expect(told.join('\n')).toMatch(/iTerm is not running/)
    // Released, so the same session may try again.
    const again = await supervisor.teleport({
      subject: subject(agentId, { name: 'cc27', host: 'caller-host' }),
      handoff: 'second try',
    })
    expect(again.ok).toBe(true)
  })

  it('releases the successor when its host never reports back', async () => {
    const { agentId, result, plan } = await teleportRemote()
    await vi.advanceTimersByTimeAsync(COUNTDOWN_MS)
    await plan

    await vi.advanceTimersByTimeAsync(REMOTE_LAUNCH_TIMEOUT_MS)

    expect(rowsFor(agentId).map(r => r.kind)).not.toContain('agent_retired')
    expect(rowsFor(result.agentId as string).map(r => r.kind)).toContain('agent_retired')
  })

  it('refuses a report that arrives after the timeout released the successor', async () => {
    const { agentId, result, plan } = await teleportRemote()
    await vi.advanceTimersByTimeAsync(COUNTDOWN_MS)
    await plan
    await vi.advanceTimersByTimeAsync(REMOTE_LAUNCH_TIMEOUT_MS)

    expect(launched(agentId, result.agentId as string).ok).toBe(false)
    await vi.advanceTimersByTimeAsync(0)
    expect(rowsFor(agentId).map(r => r.kind)).not.toContain('agent_retired')
  })

  it('refuses a report naming a different successor', async () => {
    const { agentId, plan } = await teleportRemote()
    await vi.advanceTimersByTimeAsync(COUNTDOWN_MS)
    await plan

    expect(launched(agentId, 'ffffffff').ok).toBe(false)
    await vi.advanceTimersByTimeAsync(0)
    expect(rowsFor(agentId).map(r => r.kind)).not.toContain('agent_retired')
  })

  it('tells a waiting host there is nothing to run when the human aborts', async () => {
    const { plan } = await teleportRemote()

    supervisor.abortTeleport('cc27')

    expect(await plan).toMatchObject({ ok: false })
  })

  it('answers a plan request with a refusal when nothing is teleporting', async () => {
    expect(await supervisor.teleportPlan('nobody')).toMatchObject({ ok: false })
  })

  // CC-951 e: a move off the predecessor's host is refused before the handoff while no site can launch it.
  it('refuses a cross-host move of a worktree-isolated agent before the handoff row', async () => {
    const repo = workspace()
    for (const args of [
      ['init', '-b', 'main'],
      ['-c', 'user.email=t@example.com', '-c', 'user.name=T', 'commit', '--allow-empty', '-m', 'seed'],
    ])
      execFileSync('git', args, { cwd: repo, stdio: 'ignore' })
    const agentId = await spawnAgent({ cwd: repo, isolation: 'worktree' })

    const result = await supervisor.teleport({
      subject: subject(agentId, { host: 'caller-host' }),
      handoff: 'h',
      to: os.hostname(),
    })

    expect(result).toMatchObject({
      ok: false,
      reason: expect.stringMatching(/worktree isolation.*not ended/),
    })
    expect(rowsFor(agentId).map(r => r.kind)).not.toContain('agent_handoff')
  })

  it('refuses an unknown machine, naming the known ones, and ends nothing', async () => {
    const agentId = adoptSession('cc27', workspace())

    const result = await supervisor.teleport({
      subject: subject(agentId, { name: 'cc27' }),
      handoff: 'h',
      to: 'attic',
    })
    await vi.advanceTimersByTimeAsync(COUNTDOWN_MS)

    expect(result).toMatchObject({
      ok: false,
      reason: expect.stringMatching(/unknown machine "attic"; known machines: /),
    })
    expect(rowsFor(agentId).map(r => r.kind)).not.toContain('agent_handoff')
    expect(killed).toEqual([])
  })

  it("resolves a configured alias for the caller's own host and launches there as before", async () => {
    fs.writeFileSync(
      path.join(process.env.AGENT_CHAT_HOME as string, 'config.json'),
      JSON.stringify({ machines: { mac: 'caller-host' } }),
    )
    const agentId = adoptSession('cc27', workspace())

    const result = await supervisor.teleport({
      subject: subject(agentId, { name: 'cc27', host: 'caller-host' }),
      handoff: 'h',
      to: 'mac',
    })

    expect(result).toMatchObject({ ok: true, remote: true })
  })

  it('leaves a same-host teleport launching locally', async () => {
    const cwd = workspace()
    const agentId = adoptSession('cc27', cwd)

    const result = await supervisor.teleport({
      subject: subject(agentId, { name: 'cc27', cwd }),
      handoff: 'h',
    })
    await vi.advanceTimersByTimeAsync(COUNTDOWN_MS)

    expect(result.remote).toBeUndefined()
    expect(killed[0]).toEqual({ pid: 9999, signal: 'SIGTERM' })
    expect(fs.existsSync(planPath(result.agentId as string))).toBe(true)
  })
})

/** H-12: a primary keeps Remote Control across teleport, read from its own argv or stated outright. */
describe('remote control across a teleport', () => {
  const PRIMARY = 'claude --remote-control --channels plugin:agent-chat@agent-chat-local'
  const readers: number[] = []

  async function successorArgs(argv: string | undefined, remoteControl?: boolean): Promise<string[]> {
    supervisor.close()
    makeSupervisor(undefined, pid => {
      readers.push(pid)
      return argv
    })
    const cwd = workspace()
    const agentId = adoptSession('cc27', cwd)
    const result = await supervisor.teleport({
      subject: subject(agentId, { name: 'cc27', cwd }),
      handoff: 'h',
      ...(remoteControl === undefined ? {} : { remoteControl }),
    })
    await vi.advanceTimersByTimeAsync(COUNTDOWN_MS)
    return planFor(result.agentId as string).args
  }

  beforeEach(() => {
    readers.length = 0
  })

  it("keeps it when the predecessor's own argv started it", async () => {
    const args = await successorArgs(PRIMARY)
    expect(args).toContain('--remote-control')
    expect(readers).toEqual([9999])
  })

  it('leaves it off for a predecessor launched without it', async () => {
    expect(await successorArgs('claude --channels plugin:agent-chat@agent-chat-local')).not.toContain(
      '--remote-control',
    )
  })

  it('does not count a --remote-control that sits inside the prompt', async () => {
    expect(await successorArgs('claude -- --remote-control')).not.toContain('--remote-control')
  })

  it('defaults off when the argv cannot be read, rather than guessing', async () => {
    expect(await successorArgs(undefined)).not.toContain('--remote-control')
  })

  it('reaches a spawned agent only when the spawner asks for it', async () => {
    const profile = installCoordinatorProfile()
    const asked = await spawnAgent({ name: 'rc-on', profile, surface: 'iterm-pane', remoteControl: true })
    const plain = await spawnAgent({ name: 'rc-off', profile, surface: 'iterm-pane' })
    expect(planFor(asked).args).toContain('--remote-control')
    expect(planFor(plain).args).not.toContain('--remote-control')
  })

  it("never carries it onto a worker's successor, even when the worker's argv has it", async () => {
    supervisor.close()
    makeSupervisor(undefined, () => PRIMARY)
    const agentId = await spawnAgent({ surface: 'iterm-pane' })

    const result = await supervisor.teleport({ subject: subject(agentId), handoff: 'h' })
    await vi.advanceTimersByTimeAsync(COUNTDOWN_MS)

    expect(result.ok).toBe(true)
    expect(planFor(result.agentId as string).args).not.toContain('--remote-control')
    expect(spawnRowFor(result.agentId as string)?.meta.role).toBe('worker')
  })

  it('refuses a worker that asks for it outright, before writing a handoff', async () => {
    const agentId = await spawnAgent({ surface: 'iterm-pane' })

    const result = await supervisor.teleport({ subject: subject(agentId), handoff: 'h', remoteControl: true })

    expect(result.ok).toBe(false)
    expect(result.reason).toMatch(/scout is a worker, so its successor cannot run with Remote Control/)
    expect(kinds()).not.toContain('agent_handoff')
  })

  it('lets the session say so itself, for Remote Control switched on mid-session', async () => {
    expect(await successorArgs('claude', true)).toContain('--remote-control')
    expect(await successorArgs(PRIMARY, false)).not.toContain('--remote-control')
  })
})

/** CC-951: a successor keeps its predecessor's channels, permission mode and effort. */
describe('launch flags across a teleport', () => {
  const ARGV =
    'claude --channels plugin:agent-chat@agent-chat-local plugin:voltras-channel@x --permission-mode auto --effort high'

  async function successor(argv: string | undefined, over: Record<string, unknown> = {}) {
    supervisor.close()
    makeSupervisor(undefined, () => argv)
    const cwd = workspace()
    const agentId = adoptSession('cc27', cwd)
    const result = await supervisor.teleport({
      subject: subject(agentId, { name: 'cc27', cwd }),
      handoff: 'h',
      ...over,
    })
    await vi.advanceTimersByTimeAsync(COUNTDOWN_MS)
    return planFor(result.agentId as string).args
  }

  const after = (args: string[], name: string): string | undefined => args[args.indexOf(name) + 1]

  it("carries what the predecessor's own argv shows", async () => {
    const args = await successor(ARGV)

    expect(args).toContain('plugin:voltras-channel@x')
    expect(after(args, '--permission-mode')).toBe('auto')
    expect(after(args, '--effort')).toBe('high')
  })

  it('reads this host before trusting what the caller reported', async () => {
    const args = await successor('claude', { launchSeen: { channels: ['plugin:other@x'] } })

    expect(args).not.toContain('plugin:other@x')
  })

  it("falls back to the caller's report when this host cannot read the argv", async () => {
    const args = await successor(undefined, { launchSeen: { channels: ['plugin:other@x'], effort: 'max' } })

    expect(args).toContain('plugin:other@x')
    expect(after(args, '--effort')).toBe('max')
  })

  it('hands a remote caller its own reported flags in the spec', async () => {
    const cwd = workspace()
    const agentId = adoptSession('cc27', cwd)
    await supervisor.teleport({
      subject: subject(agentId, { name: 'cc27', cwd, host: 'caller-host' }),
      handoff: 'h',
      launchSeen: { channels: ['plugin:voltras-channel@x'], permissionMode: 'plan', effort: 'low' },
    })
    const plan = supervisor.teleportPlan(agentId)
    await vi.advanceTimersByTimeAsync(COUNTDOWN_MS)

    expect((await plan).launch).toMatchObject({
      channels: ['plugin:voltras-channel@x'],
      permissionMode: 'plan',
      profile: { effort: 'low' },
    })
  })

  it("starts a remote adopted caller's successor on the model it reported (CC-1166)", async () => {
    const cwd = workspace()
    const agentId = adoptSession('cc27', cwd)
    await supervisor.teleport({
      subject: subject(agentId, { name: 'cc27', cwd, host: 'caller-host' }),
      handoff: 'h',
      launchSeen: { channels: [], model: 'sonnet' },
    })
    const plan = supervisor.teleportPlan(agentId)
    await vi.advanceTimersByTimeAsync(COUNTDOWN_MS)

    expect((await plan).launch).toMatchObject({ profile: { model: 'sonnet' } })
  })

  it("starts an adopted successor on its predecessor's argv --model when no transcript names one", async () => {
    expect(after(await successor('claude --model sonnet'), '--model')).toBe('sonnet')
  })

  it('lets an explicit model win over a carried one', async () => {
    const args = await successor(undefined, { model: 'opus', launchSeen: { channels: [], model: 'sonnet' } })

    expect(after(args, '--model')).toBe('opus')
  })

  it("keeps a spawned agent's profile model over its argv --model", async () => {
    supervisor.close()
    makeSupervisor(undefined, () => 'claude --model haiku')
    const agentId = await spawnAgent({
      name: 'alpha',
      profile: installCoordinatorProfile(),
      surface: 'iterm-pane',
    })

    const result = await supervisor.teleport({ subject: subject(agentId, { name: 'alpha' }), handoff: 'h' })
    await vi.advanceTimersByTimeAsync(COUNTDOWN_MS)

    expect(after(planFor(result.agentId as string).args, '--model')).toBe('opus')
  })
})

/** CC-883: a coordinator seat runs with Remote Control after a watchdog resume and across a teleport; a worker never does. */
describe('remote control for a coordinator seat (CC-883)', () => {
  beforeEach(() => {
    const root = workspace()
    fs.mkdirSync(path.join(root, 'seats'))
    fs.writeFileSync(path.join(root, 'seats', 'alpha.md'), '---\nname: alpha\nprefix: al\npool: p1\n---\n')
    supervisor.close()
    makeSupervisor(undefined, () => 'claude', {
      autonomyRoot: root,
      now: () => new Date(),
      shepherd: async () => undefined,
    })
  })

  async function seatSuccessor(over: Record<string, unknown> = {}, remoteControl?: boolean) {
    const agentId = await spawnAgent({ name: 'alpha', surface: 'iterm-pane', ...over })
    const result = await supervisor.teleport({
      subject: subject(agentId, { name: 'alpha' }),
      handoff: 'h',
      ...(remoteControl === undefined ? {} : { remoteControl }),
    })
    await vi.advanceTimersByTimeAsync(COUNTDOWN_MS)
    expect(result.ok).toBe(true)
    return planFor(result.agentId as string).args
  }

  it("launches a coordinator seat's successor with --remote-control though its argv lacks it", async () => {
    expect(await seatSuccessor({ profile: installCoordinatorProfile() })).toContain('--remote-control')
  })

  it("omits --remote-control from a worker seat's successor", async () => {
    expect(await seatSuccessor()).not.toContain('--remote-control')
  })

  it('lets a coordinator seat drop it outright', async () => {
    expect(await seatSuccessor({ profile: installCoordinatorProfile() }, false)).not.toContain(
      '--remote-control',
    )
  })

  async function remoteLaunch(agentId: string, name: string) {
    await supervisor.teleport({
      subject: subject(agentId, { name, host: 'caller-host' }),
      handoff: 'h',
      remoteControlSeen: true,
    })
    const plan = supervisor.teleportPlan(agentId)
    await vi.advanceTimersByTimeAsync(COUNTDOWN_MS)
    return (await plan).launch
  }

  it('carries it to a caller-side launch when the caller saw it in its own argv', async () => {
    const agentId = adoptSession('cc27', workspace())
    expect((await remoteLaunch(agentId, 'cc27'))?.remoteControl).toBe(true)
  })

  it('never hands it to a worker on another host, whatever the caller saw', async () => {
    const agentId = await spawnAgent({ surface: 'iterm-pane' })
    expect((await remoteLaunch(agentId, 'scout'))?.remoteControl).toBeUndefined()
  })

  async function resumedArgs(over: Record<string, unknown>) {
    const agentId = await spawnAgent({ surface: 'iterm-pane', ...over })
    const exit = (supervisor as unknown as { recordExit: (id: string, o: unknown) => Promise<void> })
      .recordExit
    await exit.call(supervisor, agentId, { code: 0, signal: null })
    const agent = core.agents.get(agentId)!
    const transcript = transcriptPath(agent.cwd, agent.sessionId, agent.configDir)
    fs.mkdirSync(path.dirname(transcript), { recursive: true })
    fs.writeFileSync(transcript, '{}\n')
    const resumed = await supervisor.resume(agent.name, {
      surface: 'iterm-pane',
      remoteControl: true,
      source: 'watchdog',
    })
    expect(resumed.ok).toBe(true)
    return { args: planFor(agentId).args, warnings: resumed.warnings ?? [] }
  }

  it('resumes a coordinator with --remote-control when the watchdog asks', async () => {
    const { args } = await resumedArgs({ name: 'lead-1', profile: installCoordinatorProfile() })
    expect(args).toContain('--remote-control')
  })

  it('resumes a worker without it, and says so', async () => {
    const { args, warnings } = await resumedArgs({})
    expect(args).not.toContain('--remote-control')
    expect(warnings.join(' ')).toMatch(/scout is a worker, so it resumed without Remote Control/)
  })
})

/** CC-924: a coordinator profile can carry remoteControl, which spawn and teleport honour. */
describe('remote control from the profile (CC-924)', () => {
  const PLAIN = 'claude --channels plugin:agent-chat@agent-chat-local'
  const remoteControlTail = (args: string[]) => {
    const at = args.indexOf('--remote-control')
    return args.slice(at, at + 3)
  }

  it('spawns a coordinator profile with it when the request is silent', async () => {
    const profile = installCoordinatorProfile({ remoteControl: true })
    const agentId = await spawnAgent({ name: 'rc-prof', profile, surface: 'iterm-pane' })
    expect(remoteControlTail(planFor(agentId).args)).toEqual(['--remote-control', 'rc-prof', '--'])
  })

  it('lets an explicit false override the profile', async () => {
    const profile = installCoordinatorProfile({ remoteControl: true })
    const agentId = await spawnAgent({
      name: 'rc-off',
      profile,
      surface: 'iterm-pane',
      remoteControl: false,
    })
    expect(planFor(agentId).args).not.toContain('--remote-control')
  })

  it('ignores it on a headless surface', async () => {
    const profile = installCoordinatorProfile({ remoteControl: true })
    const agentId = await spawnAgent({ name: 'rc-headless', profile, surface: 'headless' })
    expect(planFor(agentId).args).not.toContain('--remote-control')
  })

  it('refuses a worker profile that sets it', async () => {
    const profile = installCoordinatorProfile({ role: 'worker', remoteControl: true })
    const result = await supervisor.spawn({
      name: 'rc-worker',
      profile,
      brief: 'b',
      requestedBy: 'human',
      cwd: workspace(),
      isolation: 'none',
      surface: 'iterm-pane',
    })
    expect(result.ok).toBe(false)
    expect(result.reason).toMatch(/"remoteControl" needs "role": "coordinator"/)
  })

  it("keeps it across a teleport of another host's session through the profile", async () => {
    const profile = installCoordinatorProfile({ remoteControl: true })
    const agentId = await spawnAgent({ name: 'rc-far', profile, surface: 'iterm-pane' })
    await supervisor.teleport({
      subject: subject(agentId, { name: 'rc-far', host: 'caller-host' }),
      handoff: 'h',
    })
    const plan = supervisor.teleportPlan(agentId)
    await vi.advanceTimersByTimeAsync(COUNTDOWN_MS)
    expect((await plan).launch?.remoteControl).toBe(true)
  })

  it('keeps it across a same-host teleport whose argv lacks it', async () => {
    supervisor.close()
    makeSupervisor(undefined, () => PLAIN)
    const profile = installCoordinatorProfile({ remoteControl: true })
    const agentId = await spawnAgent({ name: 'rc-near', profile, surface: 'iterm-pane' })
    const result = await supervisor.teleport({ subject: subject(agentId, { name: 'rc-near' }), handoff: 'h' })
    await vi.advanceTimersByTimeAsync(COUNTDOWN_MS)
    expect(remoteControlTail(planFor(result.agentId as string).args)).toEqual([
      '--remote-control',
      'rc-near',
      '--',
    ])
  })

  it('still lets the teleport say false outright', async () => {
    const profile = installCoordinatorProfile({ remoteControl: true })
    const agentId = await spawnAgent({ name: 'rc-no', profile, surface: 'iterm-pane' })
    const result = await supervisor.teleport({
      subject: subject(agentId, { name: 'rc-no' }),
      handoff: 'h',
      remoteControl: false,
    })
    await vi.advanceTimersByTimeAsync(COUNTDOWN_MS)
    expect(planFor(result.agentId as string).args).not.toContain('--remote-control')
  })
})

describe('a seat teleport (CC-863)', () => {
  let root: string
  let shepherd: () => Promise<ShepherdRow[] | undefined>

  const shepherdRow: ShepherdRow = {
    repo: 'example/widgets',
    pr: 7,
    runId: 'run-1',
    phase: 'review',
    headSha: 'abcdef0123456789',
    stalled: null,
    branch: 'agent-chat/al-fix-7',
    task: 'demo/D-7',
    held: null,
  }

  beforeEach(() => {
    root = workspace()
    fs.mkdirSync(path.join(root, 'seats'))
    fs.writeFileSync(path.join(root, 'seats', 'alpha.md'), '---\nname: alpha\nprefix: al\npool: p1\n---\n')
    shepherd = async () => [shepherdRow]
    supervisor.close()
    makeSupervisor(undefined, undefined, {
      autonomyRoot: root,
      now: () => new Date(),
      shepherd: () => shepherd(),
    })
  })

  const seatLog = (): string => {
    const dir = path.join(root, 'logs', 'alpha')
    const [day] = fs.readdirSync(dir)
    return fs.readFileSync(path.join(dir, day as string), 'utf8')
  }

  /** The seat, one agent it spawned that is still live, and one message it had before it teleported. */
  async function seatWithAgent(): Promise<{ agentId: string; cursor: string }> {
    const agentId = await spawnAgent({ name: 'alpha' })
    const { msgId: child } = core.append({
      kind: 'agent_spawned',
      actor: 'alpha',
      target: 'al-fix-7',
      body: 'a brief',
      meta: { name: 'al-fix-7', profile: 'implementer' },
    })
    core.append({ kind: 'agent_attached', actor: 'al-fix-7', ref: child })
    const { msgId: cursor } = core.append({ kind: 'message', actor: 'peer', target: 'alpha', body: 'seen' })
    return { agentId, cursor }
  }

  it('appends the State block with the roster, Shepherd and the broker’s inbox cursor', async () => {
    const { agentId, cursor } = await seatWithAgent()

    const result = await supervisor.teleport({
      subject: subject(agentId, { name: 'alpha' }),
      handoff: 'mine',
    })
    core.append({ kind: 'message', actor: 'peer', target: 'alpha', body: 'arrived during the hop' })
    await vi.advanceTimersByTimeAsync(0)

    expect(result.ok).toBe(true)
    expect(seatLog()).toContain(
      [
        '## State at teleport 1 (agent-chat)',
        '- al-fix-7 (profile implementer, live)',
        '- Shepherd example/widgets#7 demo/D-7 review, at abcdef01 (al-fix-7)',
        `Inbox handled through ${cursor}.`,
      ].join('\n'),
    )
  })

  it('opens the successor’s first turn with the rendered seat handoff, then its own words', async () => {
    const { agentId, cursor } = await seatWithAgent()

    const result = await supervisor.teleport({
      subject: subject(agentId, { name: 'alpha' }),
      handoff: 'mine',
    })
    await vi.advanceTimersByTimeAsync(0)

    const stdin = planFor(result.agentId as string).stdin ?? ''
    expect(stdin.startsWith('Teleport: alpha handed off')).toBe(true)
    expect(stdin).toContain(`== inbox after ${cursor}`)
    expect(stdin).not.toContain('`agent-chat seats boot')
    expect(stdin).toContain('## State at teleport 1 (agent-chat)\n- al-fix-7')
    expect(stdin).toContain("Your predecessor's handoff:\n\nmine\n\n---\n\n## Broker appendix")
  })

  it('keeps the State block the seat wrote this session, and boots after its own cursor', async () => {
    const { agentId, cursor } = await seatWithAgent()
    core.append({ kind: 'message', actor: 'peer', target: 'alpha', body: 'arrived in its last turn' })
    const clock = new Date()
    const hhmm = [clock.getHours(), clock.getMinutes()].map(n => String(n).padStart(2, '0')).join(':')
    const day = [clock.getFullYear(), clock.getMonth() + 1, clock.getDate()]
      .map(n => String(n).padStart(2, '0'))
      .join('-')
    fs.mkdirSync(path.join(root, 'logs', 'alpha'), { recursive: true })
    // The bullet form some seats write, which a bare-line reader missed (review of 9507e12).
    const own = `${hhmm} writing state\n## State at teleport 4\n- al-fix-7 mid-review\n- Inbox handled through ${cursor}.\n`
    fs.writeFileSync(path.join(root, 'logs', 'alpha', `${day}.md`), own)

    const result = await supervisor.teleport({
      subject: subject(agentId, { name: 'alpha' }),
      handoff: 'mine',
    })
    await vi.advanceTimersByTimeAsync(0)

    const stdin = planFor(result.agentId as string).stdin ?? ''
    expect(seatLog()).toBe(own)
    expect(stdin).toContain(`== inbox after ${cursor}`)
    expect(stdin).not.toContain('`agent-chat seats boot')
    expect(stdin).toContain('## State at teleport 4\n- al-fix-7 mid-review')
  })

  it('tells the successor the cursor is missing rather than booting on the last few messages', async () => {
    const { agentId } = await seatWithAgent()
    const clock = new Date()
    const hhmm = [clock.getHours(), clock.getMinutes()].map(n => String(n).padStart(2, '0')).join(':')
    const day = [clock.getFullYear(), clock.getMonth() + 1, clock.getDate()]
      .map(n => String(n).padStart(2, '0'))
      .join('-')
    fs.mkdirSync(path.join(root, 'logs', 'alpha'), { recursive: true })
    fs.writeFileSync(
      path.join(root, 'logs', 'alpha', `${day}.md`),
      `${hhmm} s\n## State at teleport 4\n- al-fix-7\n`,
    )

    const result = await supervisor.teleport({
      subject: subject(agentId, { name: 'alpha' }),
      handoff: 'mine',
    })
    await vi.advanceTimersByTimeAsync(0)

    const stdin = planFor(result.agentId as string).stdin ?? ''
    expect(stdin).toContain('names no inbox cursor agent-chat could read')
    expect(stdin).not.toContain('`agent-chat seats boot alpha`')
  })

  it('still writes the block, and still teleports, when Shepherd is down', async () => {
    const { agentId } = await seatWithAgent()
    shepherd = async () => undefined

    const result = await supervisor.teleport({
      subject: subject(agentId, { name: 'alpha' }),
      handoff: 'mine',
    })
    await vi.advanceTimersByTimeAsync(0)

    expect(spawnRowFor(result.agentId as string)?.target).toBe('alpha')
    expect(seatLog()).toContain('- al-fix-7 (profile implementer, live)')
    expect(seatLog()).toContain('- Shepherd unreachable at teleport; its runs are not listed.')
  })

  it('writes no block and keeps the plain handoff for a name with no seat file', async () => {
    const agentId = await spawnAgent()

    const result = await supervisor.teleport({ subject: subject(agentId), handoff: 'the handoff' })
    await vi.advanceTimersByTimeAsync(0)

    expect(handoffPart(result.agentId as string)).toBe('the handoff')
    expect(fs.existsSync(path.join(root, 'logs'))).toBe(false)
  })
})

/**
 * CC-951: the successor's surface follows its destination's OS. The incident was an adopted
 * session on the linux broker, whose successor was handed iTerm and refused; tmux is never run
 * here, because `relaunch` is where the launch would happen and it is captured instead.
 */
describe('the surface a successor opens in', () => {
  function onPlatform(platform: NodeJS.Platform, seatTeleport = isolatedSeatTeleport()) {
    supervisor.close()
    makeSupervisor(undefined, undefined, seatTeleport, platform)
    return vi.spyOn(supervisor, 'relaunch').mockResolvedValue(undefined)
  }

  async function teleportAdopted(
    over: Record<string, unknown> = {},
    subjectOver: Record<string, unknown> = {},
  ) {
    const cwd = workspace()
    const agentId = adoptSession('cc27', cwd)
    const result = await supervisor.teleport({
      subject: subject(agentId, { name: 'cc27', cwd, ...subjectOver }),
      handoff: 'h',
      ...over,
    })
    await vi.advanceTimersByTimeAsync(COUNTDOWN_MS)
    return { agentId, result }
  }

  it('lands an adopted session on a linux broker in a tmux window when none is named', async () => {
    const relaunch = onPlatform('linux')

    const { result } = await teleportAdopted()

    expect(result.ok).toBe(true)
    expect(relaunch).toHaveBeenCalledOnce()
    expect(relaunch.mock.calls[0]?.[0].surface).toBe('tmux-window')
  })

  it('refuses a named surface the broker cannot run, before recording or ending anything', async () => {
    const relaunch = onPlatform('linux')

    const { agentId, result } = await teleportAdopted({ surface: 'iterm-window' })

    expect(result.ok).toBe(false)
    expect(result.reason).toMatch(/iterm-window.*macOS/)
    expect(rowsFor(agentId).map(r => r.kind)).not.toContain('agent_handoff')
    expect(killed).toEqual([])
    expect(relaunch).not.toHaveBeenCalled()
  })

  it('opens a named surface the broker can run', async () => {
    const relaunch = onPlatform('linux')

    const { result } = await teleportAdopted({ surface: 'headless' })

    expect(result.ok).toBe(true)
    expect(relaunch.mock.calls[0]?.[0].surface).toBe('headless')
  })

  it("opens a named surface fresh, never typed into the predecessor's pane", async () => {
    const relaunch = onPlatform('darwin')

    await teleportAdopted({ surface: 'iterm-window' }, { anchor: 'pane-1' })

    expect(relaunch.mock.calls[0]?.[0]).toMatchObject({ surface: 'iterm-window', anchor: 'pane-1' })
    expect(relaunch.mock.calls[0]?.[0].reuseAnchor).toBeUndefined()
  })

  it("takes the seat file's surface for this machine", async () => {
    const seatTeleport = isolatedSeatTeleport()
    fs.mkdirSync(path.join(seatTeleport.autonomyRoot, 'seats'))
    fs.writeFileSync(
      path.join(seatTeleport.autonomyRoot, 'seats', 'cc27.md'),
      `---\nname: cc27\nsurface: iterm-window\nsurfaces:\n  ${os.hostname()}: headless\n---\n`,
    )
    const relaunch = onPlatform('linux', seatTeleport)

    await teleportAdopted()

    expect(relaunch.mock.calls[0]?.[0].surface).toBe('headless')
  })

  it("gives a remote caller the default for its own OS, not the broker's", async () => {
    onPlatform('darwin')

    const cwd = workspace()
    const agentId = adoptSession('cc27', cwd)
    await supervisor.teleport({
      subject: subject(agentId, { name: 'cc27', cwd, host: 'caller-host' }),
      handoff: 'h',
      hostPlatform: 'linux',
    })
    const plan = supervisor.teleportPlan(agentId)
    await vi.advanceTimersByTimeAsync(COUNTDOWN_MS)

    expect((await plan).launch?.surface).toBe('tmux-window')
  })

  it('refuses a remote caller a surface its own OS cannot run', async () => {
    onPlatform('darwin')

    const { result } = await teleportAdopted(
      { surface: 'iterm-tab', hostPlatform: 'linux' },
      { host: 'caller-host' },
    )

    expect(result).toMatchObject({ ok: false, reason: expect.stringMatching(/macOS \(this host is linux\)/) })
  })
})

/**
 * CC-951 slice d: on the local path the successor launches first, and its own
 * registration is what evicts the predecessor, so the old session ends only once
 * the new one holds the name. A successor that never registers costs nothing: the
 * predecessor was never signalled and is told so.
 */
describe('successor-first ordering (CC-951)', () => {
  const PREDECESSOR_PID = 9999

  /** The predecessor's live connection, the way its MCP server holds the name. */
  function connectAs(name: string, agentId: string): Conn {
    const conn = fakeConn()
    const reply = core.register(conn, {
      t: 'register',
      name,
      workingOn: 'w',
      cwd: '/tmp',
      pid: 1,
      agentId,
      hostPid: PREDECESSOR_PID,
      host: os.hostname(),
    })
    expect(reply.ok).toBe(true)
    return conn
  }

  const signalled = () => killed.filter(k => k.pid === PREDECESSOR_PID)

  it('ends the predecessor only after its successor registers and evicts it', async () => {
    const agentId = await spawnAgent()
    const predecessor = connectAs('scout', agentId)
    stopAutoAttach()
    const evicted: Conn[] = []

    const result = await supervisor.teleport({ subject: subject(agentId), handoff: 'h' })
    await vi.advanceTimersByTimeAsync(10_000)
    expect(signalled()).toEqual([])
    expect(rowsFor(agentId).map(r => r.kind)).not.toContain('agent_stood_down')

    const successorId = result.agentId as string
    const successor = fakeConn()
    const reply = core.register(
      successor,
      { t: 'register', name: 'scout', workingOn: 'w', cwd: '/tmp', pid: 2, agentId: successorId },
      conn => evicted.push(conn),
    )
    await vi.advanceTimersByTimeAsync(0)

    expect(reply.ok).toBe(true)
    expect(evicted).toEqual([predecessor])
    expect(signalled()[0]).toEqual({ pid: PREDECESSOR_PID, signal: 'SIGTERM' })
    const order = core.events
      .agentEvents()
      .filter(r => r.ref === agentId || r.ref === successorId || r.msgId === successorId)
      .map(r => `${r.kind}:${r.ref === agentId ? 'old' : 'new'}`)
    expect(order.indexOf('agent_spawned:new')).toBeLessThan(order.indexOf('agent_attached:new'))
    expect(order.indexOf('agent_attached:new')).toBeLessThan(order.indexOf('agent_stood_down:old'))
    expect(order).toContain('agent_retired:old')
  })

  it('refuses the evicted predecessor when its MCP server reconnects', async () => {
    const agentId = await spawnAgent()
    connectAs('scout', agentId)
    stopAutoAttach()
    const result = await supervisor.teleport({ subject: subject(agentId), handoff: 'h' })
    await vi.advanceTimersByTimeAsync(0)
    const successor = fakeConn()
    core.register(successor, {
      t: 'register',
      name: 'scout',
      workingOn: 'w',
      cwd: '/tmp',
      pid: 2,
      agentId: result.agentId as string,
    })
    await vi.advanceTimersByTimeAsync(0)

    const again = core.register(fakeConn(), {
      t: 'register',
      name: 'scout',
      workingOn: 'w',
      cwd: '/tmp',
      pid: 1,
      agentId,
      hostPid: PREDECESSOR_PID,
    })

    expect(again.ok).toBe(false)
    expect(core.registry.connFor('scout')).toBe(successor)
  })

  it('keeps the predecessor and retires the successor when it never registers', async () => {
    const agentId = await spawnAgent()
    const predecessor = connectAs('scout', agentId)
    stopAutoAttach()

    const result = await supervisor.teleport({ subject: subject(agentId), handoff: 'h' })
    await vi.advanceTimersByTimeAsync(LAND_WINDOW_MS + 1_000)

    const successorId = result.agentId as string
    expect(signalled()).toEqual([])
    expect(rowsFor(agentId).map(r => r.kind)).not.toContain('agent_retired')
    expect(rowsFor(successorId).map(r => r.kind)).toContain('agent_retired')
    expect(core.registry.connFor('scout')).toBe(predecessor)
    expect(fs.existsSync(supersededMarkerPath(agentId))).toBe(false)
    expect(delivered.some(d => d.conn === predecessor && d.text.includes('You are still live'))).toBe(true)
  })

  it('lets a kept predecessor reattached after a broker restart take prompts again (CC-1450)', async () => {
    const agentId = await spawnAgent()
    supervisor.close()
    makeSupervisor()
    expect(supervisor.liveIds()).not.toContain(agentId)
    connectAs('scout', agentId)
    stopAutoAttach()

    await supervisor.teleport({ subject: subject(agentId), handoff: 'h' })
    await vi.advanceTimersByTimeAsync(LAND_WINDOW_MS + 1_000)

    expect(readBrokerLog()).toMatch(/"event":"teleport_failed".*"kept":true/)
    expect(fs.existsSync(supersededMarkerPath(agentId))).toBe(false)
    expect(staleGuardOutput(agentId)).toBe('')
  })

  /** The predecessor's own exit, as its headless child reports it. */
  async function predecessorExits(agentId: string): Promise<void> {
    const recordExit = (supervisor as unknown as { recordExit: (id: string, o: unknown) => Promise<void> })
      .recordExit
    await recordExit.call(supervisor, agentId, { code: 0, signal: null })
  }

  const humanNotices = () => core.events.humanQueue().map(item => item.text)

  it('records a predecessor that exits during the overlap without finishing or retiring it', async () => {
    const agentId = await spawnAgent()
    connectAs('scout', agentId)
    stopAutoAttach()
    core.append({
      kind: 'message',
      actor: 'scout',
      target: 'human',
      body: 'Status: DONE\nPR: example/repo#1',
    })
    const result = await supervisor.teleport({ subject: subject(agentId), handoff: 'h' })
    await vi.advanceTimersByTimeAsync(0)
    const noticesBefore = humanNotices().length

    await predecessorExits(agentId)
    await vi.advanceTimersByTimeAsync(0)

    const exited = rowsFor(agentId).find(r => r.kind === 'agent_exited')
    expect(exited?.body).toBe('exited while its teleport successor was starting')
    expect(rowsFor(agentId).map(r => r.kind)).not.toContain('agent_retired')
    expect(humanNotices()).toHaveLength(noticesBefore)

    core.register(fakeConn(), {
      t: 'register',
      name: 'scout',
      workingOn: 'w',
      cwd: '/tmp',
      pid: 2,
      agentId: result.agentId as string,
    })
    await vi.advanceTimersByTimeAsync(0)
    expect(rowsFor(agentId).filter(r => r.kind === 'agent_retired')).toHaveLength(1)
    expect(signalled()).toEqual([])
  })

  it('tells the human, not the gone predecessor, when neither is left running', async () => {
    const agentId = await spawnAgent()
    const predecessor = connectAs('scout', agentId)
    stopAutoAttach()
    const result = await supervisor.teleport({ subject: subject(agentId), handoff: 'h' })
    await vi.advanceTimersByTimeAsync(0)

    await predecessorExits(agentId)
    await vi.advanceTimersByTimeAsync(LAND_WINDOW_MS + 1_000)

    const successorId = result.agentId as string
    expect(humanNotices().some(t => t.includes('ended while its teleport successor was starting'))).toBe(true)
    expect(delivered.some(d => d.conn === predecessor && d.text.includes('You are still live'))).toBe(false)
    expect(rowsFor(successorId).map(r => r.kind)).not.toContain('agent_retired')
    expect(rowsFor(agentId).map(r => r.kind)).toContain('agent_retired')
    expect(fs.existsSync(supersededMarkerPath(agentId))).toBe(true)
  })

  it('closes a visible successor the broker opened when the teleport rolls back', async () => {
    const scripts: string[] = []
    supervisor.close()
    supervisor = new Supervisor(core, {
      countdownMs: COUNTDOWN_MS,
      seatTeleport: isolatedSeatTeleport(),
      launcherRunning: async () => false,
      surface: {
        platform: 'darwin',
        spawn: () => ({ pid: 4242, unref: () => undefined, once: () => undefined }),
        runAppleScript: async script => {
          scripts.push(script)
          return script.includes('is running') ? 'true' : 'fake-pane-uuid'
        },
      },
    })
    const agentId = await spawnAgent()
    connectAs('scout', agentId)
    stopAutoAttach()

    await supervisor.teleport({ subject: subject(agentId), handoff: 'h', surface: 'iterm-tab' })
    await vi.advanceTimersByTimeAsync(LAND_WINDOW_MS + 1_000)

    expect(scripts.some(script => script.includes('to close'))).toBe(true)
  })

  /** A predecessor teleporting under a broker whose first successor launch throws while run-agent runs. */
  async function teleportWhoseLaunchThrew(): Promise<{ agentId: string; successorId: string }> {
    supervisor.close()
    supervisor = new Supervisor(core, {
      countdownMs: COUNTDOWN_MS,
      seatTeleport: isolatedSeatTeleport(),
      launcherRunning: async () => true,
      surface: {
        platform: 'darwin',
        spawn: () => ({ pid: 4242, unref: () => undefined, once: () => undefined }),
        runAppleScript: async () => 'true',
      },
    })
    const agentId = await spawnAgent()
    connectAs('scout', agentId)
    stopAutoAttach()
    vi.spyOn(supervisor as unknown as { launchOn: () => Promise<object> }, 'launchOn').mockRejectedValueOnce(
      new Error('launch check timed out'),
    )
    const result = await supervisor.teleport({ subject: subject(agentId), handoff: 'h' })
    return { agentId, successorId: result.agentId as string }
  }

  it('keeps waiting when a retry is skipped because the successor run-agent is already running', async () => {
    const { successorId } = await teleportWhoseLaunchThrew()
    await vi.advanceTimersByTimeAsync(RELAUNCH_RETRY_MS + 1_000)
    expect(rowsFor(successorId).map(r => r.kind)).not.toContain('agent_retired')
    expect(supervisor.liveIds()).toContain(successorId)
    expect(readRuntimeState(successorId)).toBeDefined()

    core.register(fakeConn(), {
      t: 'register',
      name: 'scout',
      workingOn: 'w',
      cwd: '/tmp',
      pid: 2,
      agentId: successorId,
    })
    await vi.advanceTimersByTimeAsync(0)
    expect(signalled()[0]).toEqual({ pid: PREDECESSOR_PID, signal: 'SIGTERM' })
  })

  it('stops a skipped-retry successor that never attaches, and keeps the predecessor', async () => {
    const { agentId, successorId } = await teleportWhoseLaunchThrew()
    await vi.advanceTimersByTimeAsync(RELAUNCH_RETRY_MS + 1_000)
    expect(supervisor.liveIds()).toContain(successorId)

    // CC-1451: its run-agent runs, so the land window is extended once before it is stopped.
    await vi.advanceTimersByTimeAsync(2 * LAND_WINDOW_MS + 1_000)

    expect(supervisor.liveIds()).not.toContain(successorId)
    expect(supervisor.liveIds()).toContain(agentId)
    expect(signalled()).toEqual([])
    expect(readBrokerLog()).toMatch(/"event":"teleport_failed".*"kept":true/)
  })

  it('still ends the predecessor first when the successor reuses its pane', async () => {
    const agentId = await spawnAgent()

    const result = await supervisor.teleport({
      subject: subject(agentId, { anchor: 'w0t1p0:ANCHOR-UUID' }),
      handoff: 'h',
    })
    await vi.advanceTimersByTimeAsync(PANE_EXIT_TIMEOUT_MS)

    const kindsInOrder = core.events
      .agentEvents()
      .filter(r => r.ref === agentId || r.msgId === result.agentId)
      .map(r => r.kind)
    expect(kindsInOrder.indexOf('agent_stood_down')).toBeLessThan(kindsInOrder.lastIndexOf('agent_spawned'))
  })

  it('never falls back to headless, since its predecessor still runs (CC-1372)', async () => {
    const agentId = await spawnAgent()
    connectAs('scout', agentId)
    stopAutoAttach()
    const launchOn = vi
      .spyOn(supervisor as unknown as { launchOn: () => Promise<object> }, 'launchOn')
      .mockRejectedValue(new Error('iTerm2 is not running'))

    await supervisor.teleport({ subject: subject(agentId), handoff: 'h', surface: 'iterm-tab' })
    await vi.advanceTimersByTimeAsync(LAND_WINDOW_MS + RELAUNCH_RETRY_MS + 1_000)

    const surfaces = launchOn.mock.calls.map(call => (call as unknown[])[0])
    expect(surfaces).toEqual(['iterm-tab', 'iterm-tab'])
    expect(signalled()).toEqual([])
  })
})

/**
 * CC-951 slice f: a predecessor on another host moving to the broker's host. The broker launches
 * the successor itself, and the predecessor, which only its own host can signal, is told to end
 * itself once its successor has registered.
 */
describe('a remote predecessor moving to the broker host (CC-951)', () => {
  const REMOTE_PID = 7777

  /** The predecessor's MCP server, connected from its own host. */
  function connectFromAway(agentId: string, cwd: string): Conn {
    const conn = fakeConn()
    const reply = core.register(conn, {
      t: 'register',
      name: 'scout',
      workingOn: 'w',
      cwd,
      pid: 1,
      agentId,
      hostPid: REMOTE_PID,
      host: 'caller-host',
    })
    expect(reply.ok).toBe(true)
    return conn
  }

  async function moveHere(cwd: string) {
    const agentId = await spawnAgent()
    connectFromAway(agentId, cwd)
    stopAutoAttach()
    const result = await supervisor.teleport({
      subject: subject(agentId, { cwd, hostPid: REMOTE_PID, host: 'caller-host' }),
      handoff: 'h',
      to: os.hostname(),
      endsSelf: true,
    })
    let answered: Awaited<ReturnType<typeof supervisor.teleportPlan>> | undefined
    void supervisor.teleportPlan(agentId).then(reply => (answered = reply))
    return { agentId, result, answered: () => answered }
  }

  const registerSuccessor = (successorId: string) =>
    core.register(fakeConn(), {
      t: 'register',
      name: 'scout',
      workingOn: 'w',
      cwd: '/tmp',
      pid: 2,
      agentId: successorId,
    })

  it('refuses a cwd that does not exist on the broker host, and ends nothing', async () => {
    const missing = path.join(workspace(), 'only-on-the-mac')
    const agentId = await spawnAgent()
    connectFromAway(agentId, missing)

    const result = await supervisor.teleport({
      subject: subject(agentId, { cwd: missing, hostPid: REMOTE_PID, host: 'caller-host' }),
      handoff: 'h',
      to: os.hostname(),
      endsSelf: true,
    })
    await vi.advanceTimersByTimeAsync(LAND_WINDOW_MS)

    expect(result).toMatchObject({
      ok: false,
      reason: expect.stringMatching(/working directory .*only-on-the-mac does not exist on .*not ended/),
    })
    expect(rowsFor(agentId).map(r => r.kind)).not.toContain('agent_handoff')
    expect(rowsFor(agentId).map(r => r.kind)).not.toContain('agent_retired')
    expect(killed).toEqual([])
  })

  it('logs a route line for a cwd that does not exist on the broker host', async () => {
    const missing = path.join(workspace(), 'only-on-the-mac')
    const agentId = await spawnAgent()
    connectFromAway(agentId, missing)

    await supervisor.teleport({
      subject: subject(agentId, { cwd: missing, hostPid: REMOTE_PID, host: 'caller-host' }),
      handoff: 'h',
      to: os.hostname(),
      endsSelf: true,
    })

    expect(refusals()).toEqual([expect.objectContaining({ name: 'scout', stage: 'route' })])
  })

  /**
   * CC-1646 D2: a predecessor that landed on the Mac in its launcher's landing dir, via a handoff
   * recording the workspace it left. `meta` is that handoff's, so a chain without an origin can be built.
   */
  function landedChain(landing: string, meta: Record<string, string>): string {
    const first = core.append({
      kind: 'agent_spawned',
      actor: 'human',
      target: 'scout',
      body: 'brief',
      meta: { name: 'scout', profile: 'explorer' },
    }).msgId
    const second = core.append({
      kind: 'agent_spawned',
      actor: 'human',
      target: 'scout',
      body: 'brief',
      meta: { name: 'scout', profile: 'explorer', teleport_from: first, generation: '2' },
    }).msgId
    core.append({
      kind: 'agent_handoff',
      actor: 'scout',
      ref: first,
      body: 'h',
      meta: { successor: second, landed_cwd: landing, ...meta },
    })
    connectFromAway(second, landing)
    return second
  }

  const returnFrom = (agentId: string, cwd: string) =>
    supervisor.teleport({
      subject: subject(agentId, { cwd, hostPid: REMOTE_PID, host: 'caller-host' }),
      handoff: 'h',
      to: os.hostname(),
      endsSelf: true,
    })

  it("lands the return leg in the chain's origin_cwd when the landing dir is missing here", async () => {
    const landing = path.join(workspace(), 'agent-landing')
    const origin = workspace()
    const unrelated = workspace()
    core.append({
      kind: 'agent_handoff',
      actor: 'other',
      ref: 'someone-else',
      body: 'h',
      meta: { successor: 'x', origin_cwd: unrelated, landed_cwd: landing },
    })
    const agentId = landedChain(landing, { origin_cwd: origin })
    core.append({
      kind: 'agent_handoff',
      actor: 'other',
      ref: 'someone-else',
      body: 'h',
      meta: { successor: 'y', origin_cwd: unrelated, landed_cwd: landing },
    })

    const result = await returnFrom(agentId, landing)
    await vi.advanceTimersByTimeAsync(10_000)

    expect(result).toMatchObject({ ok: true, remote: true })
    expect(planFor(result.agentId as string).cwd).toBe(origin)
  })

  it('refuses the return leg, naming both dirs, when neither exists here', async () => {
    const landing = path.join(workspace(), 'agent-landing')
    const origin = path.join(workspace(), 'example-workspace')
    const agentId = landedChain(landing, { origin_cwd: origin })

    const result = await returnFrom(agentId, landing)

    expect(result.ok).toBe(false)
    expect(result.reason).toContain(landing)
    expect(result.reason).toContain(origin)
    expect(rowsFor(agentId).map(r => r.kind)).not.toContain('agent_retired')
  })

  it('refuses unchanged when the chain recorded no origin_cwd', async () => {
    const landing = path.join(workspace(), 'agent-landing')
    const agentId = landedChain(landing, {})

    const result = await returnFrom(agentId, landing)

    expect(result).toMatchObject({
      ok: false,
      reason: expect.stringMatching(/working directory .* does not exist/),
    })
  })

  it('refuses a caller whose agent-chat cannot end itself, and ends nothing', async () => {
    const cwd = workspace()
    const agentId = await spawnAgent()
    connectFromAway(agentId, cwd)

    const result = await supervisor.teleport({
      subject: subject(agentId, { cwd, hostPid: REMOTE_PID, host: 'caller-host' }),
      handoff: 'h',
      to: os.hostname(),
    })
    await vi.advanceTimersByTimeAsync(LAND_WINDOW_MS)

    expect(result).toMatchObject({ ok: false, reason: expect.stringMatching(/predates.*not ended/) })
    expect(rowsFor(agentId).map(r => r.kind)).not.toContain('agent_handoff')
  })

  it('launches the successor here, and tells the predecessor to end itself only after it attaches', async () => {
    const { agentId, result, answered } = await moveHere(workspace())
    await vi.advanceTimersByTimeAsync(10_000)

    const successorId = result.agentId as string
    expect(result).toMatchObject({ ok: true, remote: true })
    expect(fs.existsSync(planPath(successorId))).toBe(true)
    expect(answered()).toBeUndefined()
    expect(rowsFor(agentId).map(r => r.kind)).not.toContain('agent_stood_down')

    expect(registerSuccessor(successorId).ok).toBe(true)
    await vi.advanceTimersByTimeAsync(0)

    expect(answered()).toEqual({ ok: true, endSelf: true })
    expect(rowsFor(agentId).map(r => r.kind)).toContain('agent_retired')
    expect(killed.filter(k => k.pid === REMOTE_PID)).toEqual([])
  })

  it('keeps the predecessor and tells its host when the successor never attaches', async () => {
    const { agentId, result, answered } = await moveHere(workspace())

    await vi.advanceTimersByTimeAsync(LAND_WINDOW_MS + 1_000)

    expect(answered()).toMatchObject({ ok: false, reason: expect.stringMatching(/did not register/) })
    expect(rowsFor(agentId).map(r => r.kind)).not.toContain('agent_retired')
    expect(rowsFor(result.agentId as string).map(r => r.kind)).toContain('agent_retired')
    expect(
      core.events
        .inboxFor('scout', 5)
        .map(r => r.text)
        .join('\n'),
    ).toMatch(/still live/)
  })
})

/** CC-951 slice f: a new surface on the remote predecessor's own host opens before it ends. */
describe('a remote predecessor asking for a new surface on its own host (CC-951)', () => {
  async function newSurface(endsSelf: boolean) {
    const cwd = workspace()
    const agentId = adoptSession('cc27', cwd)
    stopAutoAttach()
    const result = await supervisor.teleport({
      subject: subject(agentId, { name: 'cc27', cwd, host: 'caller-host' }),
      handoff: 'h',
      surface: 'iterm-window',
      hostPlatform: 'darwin',
      ...(endsSelf ? { endsSelf: true } : {}),
    })
    await vi.advanceTimersByTimeAsync(COUNTDOWN_MS)
    return {
      cwd,
      agentId,
      successorId: result.agentId as string,
      plan: await supervisor.teleportPlan(agentId),
    }
  }

  it('hands a successor-first spec, and sends endSelf only once the successor attaches', async () => {
    const { cwd, agentId, successorId, plan } = await newSurface(true)
    expect(plan.launch).toMatchObject({ surface: 'iterm-window', successorFirst: true })

    expect(supervisor.teleportLaunched(agentId, { successor: successorId, ok: true })).toEqual({ ok: true })
    // Asked at once, before any continuation runs: it must not get the launch plan back.
    let answered: Awaited<ReturnType<typeof supervisor.teleportPlan>> | undefined
    void supervisor.teleportPlan(agentId).then(reply => (answered = reply))
    await vi.advanceTimersByTimeAsync(10_000)
    expect(answered).toBeUndefined()
    expect(rowsFor(agentId).map(r => r.kind)).not.toContain('agent_retired')

    core.register(fakeConn(), {
      t: 'register',
      name: 'cc27',
      workingOn: 'w',
      cwd,
      pid: 2,
      agentId: successorId,
    })
    await vi.advanceTimersByTimeAsync(0)

    expect(answered).toEqual({ ok: true, endSelf: true })
    expect(rowsFor(agentId).map(r => r.kind)).toContain('agent_retired')
  })

  it('keeps the CC-913 order for a caller whose agent-chat cannot end itself', async () => {
    const { plan } = await newSurface(false)

    expect(plan.launch?.surface).toBe('iterm-window')
    expect(plan.launch).not.toHaveProperty('successorFirst')
  })
})

/**
 * CC-1451: a blocked broker loop can drain a running successor's register frame minutes late. The
 * land window runs from the end of the launch, and a successor still running when it ends gets one
 * more window before it is stopped.
 */
describe('a successor-first successor whose register frame is late (CC-1451)', () => {
  const PREDECESSOR_PID = 9999
  const LAUNCH_MS = 90_000

  function supervisorWhoseRunAgent(running: boolean): void {
    supervisor.close()
    supervisor = new Supervisor(core, {
      countdownMs: COUNTDOWN_MS,
      seatTeleport: isolatedSeatTeleport(),
      launcherRunning: async () => running,
      surface: {
        platform: 'darwin',
        spawn: () => ({ pid: 4242, unref: () => undefined, once: () => undefined }),
        runAppleScript: async script => (script.includes('is running') ? 'true' : 'fake-pane-uuid'),
      },
    })
  }

  async function teleportSuccessorFirst(): Promise<{
    agentId: string
    successorId: string
    predecessor: Conn
  }> {
    const agentId = await spawnAgent()
    const predecessor = fakeConn()
    core.register(predecessor, {
      t: 'register',
      name: 'scout',
      workingOn: 'w',
      cwd: '/tmp',
      pid: 1,
      agentId,
      hostPid: PREDECESSOR_PID,
      host: os.hostname(),
    })
    stopAutoAttach()
    const result = await supervisor.teleport({ subject: subject(agentId), handoff: 'h' })
    return { agentId, successorId: result.agentId as string, predecessor }
  }

  const registerSuccessor = (successorId: string) =>
    core.register(fakeConn(), {
      t: 'register',
      name: 'scout',
      workingOn: 'w',
      cwd: '/tmp',
      pid: 2,
      agentId: successorId,
    })

  const extensions = () => readBrokerLog().match(/"event":"teleport_land_extended"/g)?.length ?? 0
  const keptFailures = () => readBrokerLog().match(/"event":"teleport_failed".*"kept":true/g)?.length ?? 0

  it('completes a teleport whose launch took 90s and whose successor attached 290s after it', async () => {
    const relaunch = supervisor.relaunch.bind(supervisor)
    vi.spyOn(supervisor, 'relaunch').mockImplementation(async input => {
      await new Promise(resolve => setTimeout(resolve, LAUNCH_MS))
      return relaunch(input)
    })
    const { successorId } = await teleportSuccessorFirst()
    await vi.advanceTimersByTimeAsync(COUNTDOWN_MS + LAUNCH_MS + 290_000)

    expect(registerSuccessor(successorId).ok).toBe(true)
    await vi.advanceTimersByTimeAsync(0)

    expect(killed.filter(k => k.pid === PREDECESSOR_PID)[0]).toEqual({
      pid: PREDECESSOR_PID,
      signal: 'SIGTERM',
    })
    expect(rowsFor(successorId).map(r => r.kind)).not.toContain('agent_retired')
    expect(readBrokerLog()).toContain('"event":"teleport_completed"')
    expect(keptFailures()).toBe(0)
  })

  it('extends a running successor that never attaches once, then keeps the predecessor', async () => {
    supervisorWhoseRunAgent(true)
    const { agentId, successorId } = await teleportSuccessorFirst()

    await vi.advanceTimersByTimeAsync(COUNTDOWN_MS + LAND_WINDOW_MS + 1_000)
    expect(extensions()).toBe(1)
    expect(supervisor.liveIds()).toContain(successorId)
    expect(keptFailures()).toBe(0)

    await vi.advanceTimersByTimeAsync(LAND_WINDOW_MS)

    expect(extensions()).toBe(1)
    expect(keptFailures()).toBe(1)
    expect(supervisor.liveIds()).not.toContain(successorId)
    expect(supervisor.liveIds()).toContain(agentId)
    expect(rowsFor(successorId).map(r => r.kind)).toContain('agent_retired')
    expect(killed.filter(k => k.pid === PREDECESSOR_PID)).toEqual([])
  })

  it('extends a successor whose hooks wrote activity under its session id inside the window', async () => {
    const { successorId } = await teleportSuccessorFirst()
    await vi.advanceTimersByTimeAsync(COUNTDOWN_MS + 60_000)
    const sessionId = core.agents.get(successorId)?.sessionId as string
    core.append({ kind: 'seat_activity', actor: 'seat-x', ref: sessionId, meta: { tool: 'Bash' } })

    await vi.advanceTimersByTimeAsync(LAND_WINDOW_MS)

    expect(extensions()).toBe(1)
    expect(supervisor.liveIds()).toContain(successorId)
    expect(keptFailures()).toBe(0)
  })

  it('fails a dead successor that never attaches at the original window, with no extension', async () => {
    const { agentId, successorId, predecessor } = await teleportSuccessorFirst()

    await vi.advanceTimersByTimeAsync(COUNTDOWN_MS + LAND_WINDOW_MS + 1_000)

    expect(extensions()).toBe(0)
    expect(keptFailures()).toBe(1)
    expect(readBrokerLog()).toContain(`did not register within ${LAND_WINDOW_MS / 1000}s`)
    expect(rowsFor(successorId).map(r => r.kind)).toContain('agent_retired')
    expect(rowsFor(agentId).map(r => r.kind)).not.toContain('agent_retired')
    expect(core.registry.connFor('scout')).toBe(predecessor)
  })
})
