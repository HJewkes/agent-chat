import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BrokerCore, type Conn } from '../broker/core.js'
import { EventLog } from '../broker/event-log.js'
import { brokerHost } from '../broker/host-guard.js'
import { Registry } from '../broker/registry.js'
import { Supervisor } from '../agents/supervisor.js'
import { transcriptPath } from '../agents/transcript.js'
import type { ShepherdSkipPort } from '../agents/isolation/shepherd-skip.js'
import {
  DONE_GRACE_MS,
  IdleDoneSweep,
  SLOW_RECHECK_MS,
  transcriptFacts,
  type IdleDoneResult,
  type WhenDone,
} from '../agents/isolation/retire-idle-done.js'
import { inboxSpoolDir } from '../server/inbox-spool.js'
import { resolveAutoRetireWhenDone } from '../config.js'
import type { AgentIdentity } from '../protocol.js'
import { autoAttach } from './broker-harness.js'

/**
 * CC-1754 and CC-1755: a worker still running after its DONE report is ended, parked and retired. Every
 * process here is a fake: `process.kill` is stubbed, so no signal ever leaves the test.
 */

const HOST_PID = 4242
const IDLE_MS = 6 * 3_600_000
const tmpDirs: string[] = []
let home: string
let core: BrokerCore
let sup: Supervisor
let sweep: IdleDoneSweep
let settings: WhenDone
let skip: ShepherdSkipPort
let terms: number[]
let alive: boolean
let conn: Conn | undefined
let onTerm: () => void
let exitChild: () => void
let stopAutoAttach: () => void

const tmp = (prefix: string): string => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)))
  tmpDirs.push(dir)
  return dir
}
const git = (args: string[], cwd: string): string =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim()

function repoWithOrigin(): string {
  const repo = tmp('idle-repo-')
  const origin = tmp('idle-origin-')
  git(['init', '-q', '--bare', '-b', 'main'], origin)
  git(['init', '-q', '-b', 'main'], repo)
  git(['config', 'user.email', 'test@example.com'], repo)
  git(['config', 'user.name', 'Test'], repo)
  git(['config', 'commit.gpgsign', 'false'], repo)
  git(['commit', '-q', '--allow-empty', '-m', 'seed'], repo)
  git(['remote', 'add', 'origin', origin], repo)
  git(['fetch', '-q', repo, 'main:main'], origin)
  git(['fetch', '-q', 'origin'], repo)
  return repo
}

function newSupervisor(): Supervisor {
  return new Supervisor(core, {
    surface: {
      platform: 'linux',
      spawn: () => ({
        pid: HOST_PID,
        unref: () => undefined,
        once: (event: string, listener: (...args: unknown[]) => void) => {
          if (event === 'exit') exitChild = () => listener(null, 'SIGTERM')
        },
      }),
    },
    nameFreeMs: 300,
    cwdLister: () => Promise.resolve([]),
    processProbe: { isAlive: () => alive, readArgv: () => undefined, sessionRecords: () => [] },
    shepherdSkip: skip,
    autoRetireWhenDone: () => settings,
  })
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  home = tmp('idle-home-')
  process.env.AGENT_CHAT_HOME = home
  settings = { mode: true, idleMs: IDLE_MS }
  skip = { activeRuns: () => Promise.resolve([]), hasOpenPr: () => Promise.resolve(false) }
  terms = []
  alive = true
  conn = undefined
  onTerm = () => undefined
  const events = new EventLog(path.join(home, 'events.db'))
  core = new BrokerCore(() => undefined, { events, registry: new Registry<Conn>(Date.now, () => 'yes') })
  stopAutoAttach = autoAttach(core)
  vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
    if (pid !== HOST_PID || signal !== 'SIGTERM') return true
    terms.push(pid)
    onTerm()
    alive = false
    if (conn !== undefined) core.drop(conn)
    queueMicrotask(() => exitChild())
    return true
  })
  sup = newSupervisor()
  sweep = sup.idleDoneSweep()!
})

afterEach(() => {
  stopAutoAttach()
  sup.close()
  vi.restoreAllMocks()
  vi.useRealTimers()
  delete process.env.AGENT_CHAT_HOME
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

const say = (actor: string, target: string, body: string, kind: 'message' | 'broadcast' = 'message') =>
  core.append({ kind, actor, target, body }).msgId
const later = (ms: number): void => void vi.setSystemTime(Date.now() + ms)
const stateOf = (agent: AgentIdentity): string | undefined =>
  core.agents.roster({ includeRetired: true }).find(a => a.agentId === agent.agentId)?.state

const prompt = (content: unknown, over = {}) => ({ type: 'user', message: { content }, ...over })
const toolCall = (name: string) => ({
  type: 'assistant',
  message: { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 't', name, input: {} }] },
})
const toolResult = (content: string) => prompt([{ type: 'tool_result', tool_use_id: 't', content }])
const turnEnd = {
  type: 'assistant',
  message: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'Reported.' }] },
}
const CHAT_SEND = 'mcp__plugin_agent-chat_agent-chat__chat_send'

function transcribe(agent: AgentIdentity, rows: object[]): void {
  const file = transcriptPath(agent.cwd, agent.sessionId, agent.configDir)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const timestamp = new Date().toISOString()
  fs.appendFileSync(file, rows.map(r => `${JSON.stringify({ timestamp, ...r })}\n`).join(''))
}

function register(agent: AgentIdentity): void {
  conn = {} as Conn
  const { agentId, name } = agent
  const host = brokerHost()
  const frame = {
    t: 'register',
    name,
    workingOn: '',
    cwd: agent.cwd,
    pid: 2,
    hostPid: HOST_PID,
    host,
    agentId,
  }
  expect(core.register(conn, frame as Parameters<typeof core.register>[1]).ok).toBe(true)
}

async function running(name = 'worker-a', over: Record<string, unknown> = {}): Promise<AgentIdentity> {
  const spawned = await sup.spawn({
    name,
    profile: 'explorer',
    brief: 'do the task',
    requestedBy: 'lead',
    cwd: tmp('idle-cwd-'),
    isolation: 'none',
    surface: 'headless',
    spawnerConfigDir: tmp('idle-account-'),
    ...over,
  })
  expect(spawned.reason).toBeUndefined()
  const agent = core.agents.get(spawned.agentId as string)!
  register(agent)
  return core.agents.get(agent.agentId)!
}

/** The report as Claude Code leaves it: work, then the send, then the end of the turn. */
function report(agent: AgentIdentity, text = 'Status: DONE'): void {
  transcribe(agent, [toolCall('Bash'), toolResult('ok'), toolCall(CHAT_SEND)])
  say(agent.name, agent.spawnedBy, text)
  transcribe(agent, [toolResult('sent'), turnEnd])
}

async function doneWorker(name?: string, over: Record<string, unknown> = {}): Promise<AgentIdentity> {
  const agent = await running(name, over)
  report(agent)
  later(DONE_GRACE_MS)
  return agent
}

const treeWorker = async (): Promise<{ agent: AgentIdentity; repo: string }> => {
  const repo = repoWithOrigin()
  return { agent: await doneWorker('worker-t', { cwd: repo, isolation: 'worktree' }), repo }
}

async function expectKept(agent: AgentIdentity, reason: string | RegExp): Promise<void> {
  const [result] = (await sweep.pass()) as (IdleDoneResult & { reason: string })[]
  expect(result).toMatchObject({ action: 'kept', reason: expect.stringMatching(reason) })
  expect(terms).toEqual([])
  expect(stateOf(agent)).toBe('live')
}

describe('a worker still running after its DONE report', () => {
  it('is ended and retired, its tree removed and its branch kept', async () => {
    const { agent, repo } = await treeWorker()

    expect(await sweep.pass()).toMatchObject([{ action: 'retired', rule: 'done', name: 'worker-t' }])

    expect(terms).toEqual([HOST_PID])
    expect(stateOf(agent)).toBe('retired')
    expect(fs.existsSync(agent.cwd)).toBe(false)
    expect(git(['branch', '--list', 'agent-chat/worker-t'], repo)).not.toBe('')
  })

  it('is left alone until two minutes after the report', async () => {
    const agent = await running()
    report(agent)
    later(DONE_GRACE_MS - 1)
    expect(await sweep.pass()).toEqual([])

    later(1)
    expect(await sweep.pass()).toMatchObject([{ action: 'retired' }])
  })

  it('is retired when it was launched before a broker restart', async () => {
    const agent = await doneWorker()
    sup.close()
    sup = newSupervisor()

    expect(await sup.idleDoneSweep()!.pass()).toMatchObject([{ action: 'retired' }])
    expect(stateOf(agent)).toBe('retired')
  })

  it('continues through resume_session once retired', async () => {
    const agent = await doneWorker()
    await sweep.pass()
    // A requested config dir must sit under home, and CI's temp dir does not.
    vi.spyOn(os, 'homedir').mockReturnValue(path.dirname(agent.configDir as string))

    const again = await sup.spawn({
      name: 'worker-a',
      profile: 'explorer',
      brief: 'one more thing',
      requestedBy: 'lead',
      cwd: agent.cwd,
      isolation: 'none',
      surface: 'headless',
      configDir: agent.configDir as string,
      resumeSession: agent.sessionId,
    })

    expect(again).toMatchObject({ ok: true })
  })
})

describe('the setting', () => {
  it('ends nothing in log mode, and logs a worker once', async () => {
    settings = { ...settings, mode: 'log' }
    const agent = await doneWorker()
    const log = vi.fn()
    const port = (sweep as unknown as { port: ConstructorParameters<typeof IdleDoneSweep>[0] }).port
    const logging = new IdleDoneSweep(port, log)

    await logging.pass()
    await logging.pass()

    expect(log.mock.calls).toEqual([
      [{ agentId: agent.agentId, name: 'worker-a', action: 'would_retire', rule: 'done' }],
    ])
    expect(terms).toEqual([])
    expect(stateOf(agent)).toBe('live')
  })

  it('checks nothing when it is false', async () => {
    settings = { ...settings, mode: false }
    await doneWorker()
    expect(await sweep.pass()).toEqual([])
  })

  it.each([
    [{}, 'log', 6],
    [{ autoRetire: true }, 'log', 6],
    [{ autoRetire: { whenDone: true, idleHours: 2 } }, true, 2],
    [{ autoRetire: { whenDone: false } }, false, 6],
    [{ autoRetire: { whenDone: 'yes', idleHours: 0 } }, 'log', 6],
  ])('reads %j as %s with %s idle hours', (config, mode, hours) => {
    fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify(config))
    expect(resolveAutoRetireWhenDone()).toEqual({ mode, idleMs: hours * 3_600_000 })
  })
})

describe('the idle backstop', () => {
  /** A peer's message stops the two-minute rule, which leaves only the backstop. */
  const written = async (): Promise<AgentIdentity> => {
    const agent = await doneWorker()
    say('peer', agent.name, 'thanks')
    return agent
  }

  it('retires at the idle limit and not before, whatever peers wrote', async () => {
    const agent = await written()
    later(IDLE_MS - DONE_GRACE_MS - 1)
    expect(await sweep.pass()).toEqual([])
    expect(stateOf(agent)).toBe('live')

    later(1)
    expect(await sweep.pass()).toMatchObject([{ action: 'retired', rule: 'idle' }])
  })

  it('is not reset by a reply to a broadcast', async () => {
    const agent = await written()
    later(IDLE_MS / 2)
    say('peer', agent.name, 'who is around?', 'broadcast')
    transcribe(agent, [
      prompt('<channel>', { isMeta: true }),
      toolCall(CHAT_SEND),
      toolResult('sent'),
      turnEnd,
    ])
    say(agent.name, 'peer', 'me')
    later(IDLE_MS / 2)

    expect(await sweep.pass()).toMatchObject([{ action: 'retired', rule: 'idle' }])
  })

  it('is reset by a real tool call', async () => {
    const agent = await written()
    later(IDLE_MS / 2)
    transcribe(agent, [toolCall('Bash'), toolResult('ok'), turnEnd])
    later(IDLE_MS / 2)
    await expectKept(agent, 'worked since its report')

    later(IDLE_MS / 2)
    expect(await sweep.pass()).toMatchObject([{ action: 'retired', rule: 'idle' }])
  })
})

describe('work that would be lost', () => {
  it('keeps a worker with uncommitted work running', async () => {
    const { agent } = await treeWorker()
    fs.writeFileSync(path.join(agent.cwd, 'draft.txt'), 'unsaved\n')
    await expectKept(agent, /uncommitted changes/)
  })

  it('keeps a worker with an unpushed commit running', async () => {
    const { agent } = await treeWorker()
    git(['commit', '-q', '--allow-empty', '-m', 'local'], agent.cwd)
    await expectKept(agent, /1 commit\(s\)/)
  })

  it('leaves it exited with its tree when a file appears during shutdown', async () => {
    const { agent } = await treeWorker()
    onTerm = () => fs.writeFileSync(path.join(agent.cwd, 'late.txt'), 'unsaved\n')

    expect(await sweep.pass()).toMatchObject([
      { action: 'ended', reason: expect.stringMatching(/uncommitted/) },
    ])

    expect(stateOf(agent)).toBe('exited')
    expect(fs.existsSync(path.join(agent.cwd, 'late.txt'))).toBe(true)
  })

  it('leaves it resumable when a message arrives during shutdown', async () => {
    const agent = await doneWorker()
    onTerm = () => void say('lead', agent.name, 'one more thing')

    expect(await sweep.pass()).toMatchObject([{ action: 'ended', reason: expect.stringMatching(/message/) }])

    expect(stateOf(agent)).toBe('exited')
    expect(await sup.resume('worker-a', { requestedBy: 'lead' })).toMatchObject({ ok: true })
  })

  it('keeps a worker whose open PR no Shepherd run holds, and one Shepherd cannot answer for', async () => {
    skip.hasOpenPr = () => Promise.resolve(true)
    const { agent } = await treeWorker()
    await expectKept(agent, /open PR/)

    skip.activeRuns = () => Promise.reject(new Error('down'))
    later(SLOW_RECHECK_MS)
    await expectKept(agent, /Shepherd could not be read/)
  })
})

describe('work that is not reported', () => {
  it.each(['Status: BLOCKED', 'Status: NEEDS_CONTEXT', 'Status: IN PROGRESS', 'Verdict: MERGE'])(
    'keeps a worker whose newest report is %s',
    async text => {
      const agent = await doneWorker()
      report(agent, text)
      later(IDLE_MS)
      expect(await sweep.pass()).toEqual([])
      expect(terms).toEqual([])
    },
  )

  it('keeps a worker its spawner or the human wrote to, until it reports again', async () => {
    for (const from of ['lead', 'human']) {
      const agent = await doneWorker(`worker-${from}`)
      say(from, agent.name, 'also fix the docs')
      later(IDLE_MS)
      await expectKept(agent, /wrote to it after its report/)
      report(agent)
      later(DONE_GRACE_MS)
      expect(await sweep.pass()).toMatchObject([{ action: 'retired' }])
      terms = []
      alive = true
    }
  })

  it('keeps a worker mid-turn', async () => {
    const agent = await doneWorker()
    transcribe(agent, [toolCall('Bash')])
    await expectKept(agent, /turn has not ended/)
  })

  it('keeps a worker whose transcript cannot be read', async () => {
    const agent = await doneWorker()
    fs.rmSync(transcriptPath(agent.cwd, agent.sessionId, agent.configDir))
    await expectKept(agent, /transcript is unreadable/)
  })

  it('keeps a worker somebody typed to in its own window', async () => {
    const agent = await doneWorker()
    transcribe(agent, [prompt('what did you change?', { origin: { kind: 'human' } }), turnEnd])
    await expectKept(agent, /typed to it/)
  })

  it('keeps a worker with mail in its spool, or a spool that cannot be read', async () => {
    const agent = await doneWorker()
    const dir = inboxSpoolDir(agent.agentId)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, `${Date.now()}-m1.json`), '{}')
    await expectKept(agent, /unread mail/)

    fs.rmSync(dir, { recursive: true })
    fs.writeFileSync(dir, 'not a directory')
    await expectKept(agent, /unread mail/)
  })

  it('keeps a worker whose background task started more than 256 KB of transcript ago', async () => {
    const agent = await running()
    transcribe(agent, [toolCall('Bash'), toolResult('Command running in background with ID: b7')])
    transcribe(agent, [toolCall('Read'), toolResult('x'.repeat(300 * 1024))])
    report(agent)
    later(DONE_GRACE_MS)
    await expectKept(agent, /background task/)

    transcribe(agent, [
      prompt('<task-id>b7</task-id><status>completed</status>', { origin: { kind: 'task-notification' } }),
      turnEnd,
    ])
    later(SLOW_RECHECK_MS)
    expect(await sweep.pass()).toMatchObject([{ action: 'retired' }])
  })

  it('keeps a worker waiting on a question, and after the answer until a new DONE', async () => {
    const agent = await doneWorker()
    const { msgId } = core.append({
      kind: 'question',
      actor: agent.name,
      target: 'human',
      body: 'which one?',
    })
    await expectKept(agent, /waiting on a question/)

    core.append({ kind: 'answer', actor: 'human', target: agent.name, ref: msgId, body: 'the first' })
    later(IDLE_MS)
    await expectKept(agent, /wrote to it after its report/)

    report(agent)
    later(DONE_GRACE_MS)
    expect(await sweep.pass()).toMatchObject([{ action: 'retired' }])
  })

  it('keeps a worker with an agent of its own still live', async () => {
    const agent = await doneWorker()
    core.append({ kind: 'agent_spawned', actor: agent.name, target: 'helper', msgId: 'h1', body: 'b' })
    core.append({ kind: 'agent_attached', actor: 'helper', ref: 'h1' })
    await expectKept(agent, /agent it spawned/)
  })
})

describe('who is never ended', () => {
  /** A live row written straight to the log, for identities this supervisor would not launch. */
  function row(name: string, meta: Record<string, string>): AgentIdentity {
    const cwd = tmp('idle-cwd-')
    const { msgId } = core.append({
      kind: 'agent_spawned',
      actor: 'lead',
      target: name,
      body: 'b',
      meta: { name, cwd, session_id: `s-${name}`, config_dir: tmp('idle-account-'), role: 'worker', ...meta },
    })
    const agent = core.agents.get(msgId)!
    register(agent)
    return core.agents.get(msgId)!
  }

  it.each([
    ['a reviewer profile', 'worker-a', { profile: 'bd-reviewer' }],
    ['an adversary profile', 'worker-a', { profile: 'opus-adversary' }],
    ['a reviewer name', 'rv-widget', { profile: 'bd-implementer' }],
    [
      'a coordinator with a worker-like profile name',
      'worker-a',
      { profile: 'planner-x', role: 'coordinator' },
    ],
    ['a row with no recorded role', 'worker-a', { profile: 'bd-implementer', role: '' }],
    ['an adopted session', 'worker-a', { profile: 'bd-implementer', origin: 'adopted' }],
    ['a worker on another host', 'worker-a', { profile: 'bd-implementer', host: 'elsewhere' }],
    ['a keep_warm worker', 'worker-a', { profile: 'bd-implementer', keep_warm: 'true' }],
  ])('keeps %s after DONE and after a verdict', async (_label, name, meta) => {
    const agent = row(name, meta)
    report(agent)
    later(IDLE_MS)
    await expectKept(agent, /not a plain|another host|keep_warm/)

    report(agent, 'Verdict: MERGE')
    later(IDLE_MS)
    expect(await sweep.pass()).toEqual([])
    expect(terms).toEqual([])
  })

  it('retires the same plain row, so the cases above differ only in what they name', async () => {
    const agent = row('worker-a', { profile: 'bd-implementer' })
    report(agent)
    later(DONE_GRACE_MS)
    expect(await sweep.pass()).toMatchObject([{ action: 'retired' }])
    expect(stateOf(agent)).toBe('retired')
  })

  it('never signals a connection that is not bound to the agent', async () => {
    const agent = await doneWorker()
    core.drop(conn!)
    core.append({ kind: 'agent_attached', actor: agent.name, ref: agent.agentId })
    await expectKept(agent, /connection is not its own/)
  })
})

describe('keep_warm on the other automatic paths', () => {
  it('is recorded at spawn and skipped by the final-report and finished passes', async () => {
    sup.close()
    sup = new Supervisor(core, {
      surface: {
        platform: 'linux',
        spawn: () => ({ pid: 1, unref: () => undefined, once: () => undefined }),
      },
      shepherdSkip: skip,
      autoRetireOnReport: () => true,
    })
    const agent = await running('worker-w', { keepWarm: true })
    report(agent)
    core.drop(conn!)
    const { recordExit } = sup as unknown as { recordExit: (id: string, o: object) => Promise<void> }
    await recordExit.call(sup, agent.agentId, { code: 0, signal: null })
    expect(stateOf(agent)).toBe('exited')

    const { plan } = await sup.retireFinished({ prefix: 'worker-w' })
    expect(plan).toMatchObject([{ action: 'skip', reason: expect.stringMatching(/keep_warm/) }])
    expect(await sup.retire('worker-w')).toMatchObject({ ok: true })
  })
})

describe('transcriptFacts', () => {
  it('reads a working row with no time as unknown, which never counts as idle', () => {
    const text = [toolCall('Bash'), turnEnd].map(r => JSON.stringify(r)).join('\n')
    expect(transcriptFacts(text, 1).lastWorkAt).toBeNaN()
  })
})
