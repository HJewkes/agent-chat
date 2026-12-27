import crypto from 'node:crypto'
import os from 'node:os'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  claudeSessionId,
  detectHarness,
  hostIdentity,
  sessionHost,
  type SessionHost,
} from '../server/host.js'
import {
  CODEX_INSTRUCTIONS,
  CODEX_QUEUE_INSTRUCTIONS,
  INSTRUCTIONS,
  instructionsFor,
  registerProvisionally,
  requestedCodexName,
} from '../server/index.js'
import { CODEX_KEEP_ENV } from '../server/inbox-spool.js'
import { ToolHandler } from '../server/tools.js'
import { Registry } from '../broker/registry.js'
import type { BrokerClient } from '../client/broker-client.js'
import type { Conn } from '../broker/core.js'
import type { ClientMessage, ServerMessage } from '../protocol.js'

/**
 * CC-1508. Codex sets no `CLAUDE_CODE_SESSION_ID`, so its sessions never
 * auto-registered, and it drops channel pushes, so the instructions promised it
 * messages that never arrive. All ids and hostnames here are synthetic.
 */

type RegisterFrame = Extract<ClientMessage, { t: 'register' }>

const recordingBroker = (accept: (frame: RegisterFrame) => boolean = () => true) => {
  const frames: RegisterFrame[] = []
  const broker = {
    request: async (frame: ClientMessage): Promise<ServerMessage> => {
      const register = frame as RegisterFrame
      frames.push(register)
      return { t: 'register_result', ok: accept(register), name: register.name } as ServerMessage
    },
  }
  return { broker, frames }
}

describe('detecting a Codex host', () => {
  it('takes the environment override', () => {
    expect(detectHarness({ AGENT_CHAT_HOST: 'codex' }, 'zsh')).toBe('codex')
  })

  it('recognises a parent process named codex, by bare name or path', () => {
    expect(detectHarness({}, 'codex')).toBe('codex')
    expect(detectHarness({}, '/opt/example/bin/codex\n')).toBe('codex')
  })

  it('treats anything else as Claude Code', () => {
    expect(detectHarness({}, 'claude')).toBe('claude-code')
    expect(detectHarness({}, undefined)).toBe('claude-code')
    expect(detectHarness({ AGENT_CHAT_HOST: 'other' }, 'node')).toBe('claude-code')
  })
})

describe('the identity a session registers under', () => {
  it('mints a Codex id from the host pid and machine', () => {
    expect(sessionHost('codex', { hostPid: 4321 }, 'example-host')).toEqual({
      harness: 'codex',
      hostPid: 4321,
      sessionId: 'codex:4321@example-host',
    })
  })

  it('ignores a Claude Code session id a Codex host inherited', () => {
    const host = sessionHost('codex', { sessionId: 'inherited-parent-id', hostPid: 4321 }, 'example-host')
    expect(host.sessionId).toBe('codex:4321@example-host')
  })

  it('has no id under Codex once the host pid is gone', () => {
    expect(sessionHost('codex', {}, 'example-host')).toEqual({ harness: 'codex' })
  })

  it('keeps the Claude Code identity as it was', () => {
    const identity = { sessionId: '00000000-0000-4000-8000-000000000001', hostPid: 4321 }
    expect(sessionHost('claude-code', identity, 'example-host')).toEqual({
      harness: 'claude-code',
      ...identity,
    })
  })
})

describe('provisional registration', () => {
  const codex: SessionHost = { harness: 'codex', hostPid: 4321, sessionId: 'codex:4321@example-host' }

  it('runs under Codex with no CLAUDE_CODE_SESSION_ID, declaring the harness', async () => {
    const { broker, frames } = recordingBroker()

    const name = await registerProvisionally(broker, codex)

    expect(name).toBeDefined()
    expect(frames).toHaveLength(1)
    expect(frames[0]).toMatchObject({
      provisional: true,
      sessionId: 'codex:4321@example-host',
      hostPid: 4321,
      declared: { harness: 'codex' },
    })
    expect(frames[0]).not.toHaveProperty('harness')
  })

  it('disambiguates a Codex collision by host pid, not the shared hostname', async () => {
    const { broker, frames } = recordingBroker(() => frames.length > 1)

    const name = await registerProvisionally(broker, codex)

    expect(name).toMatch(/-4321$/)
  })

  it('stays silent with no session id at all', async () => {
    const { broker, frames } = recordingBroker()

    expect(await registerProvisionally(broker, { harness: 'codex' })).toBeUndefined()
    expect(await registerProvisionally(broker, { harness: 'claude-code', hostPid: 4321 })).toBeUndefined()
    expect(frames).toHaveLength(0)
  })

  it('declares nothing for a Claude Code session', async () => {
    const { broker, frames } = recordingBroker()
    const sessionId = '00000000-0000-4000-8000-000000000001'

    await registerProvisionally(broker, { harness: 'claude-code', sessionId, hostPid: 4321 })

    expect(frames[0]).toMatchObject({ provisional: true, sessionId, hostPid: 4321 })
    expect(frames[0]).not.toHaveProperty('declared')
    expect(frames[0]).not.toHaveProperty('harness')
  })
})

describe('a name codex run asked for (CC-1545)', () => {
  const codex: SessionHost = { harness: 'codex', hostPid: 4321, sessionId: 'codex:4321@example-host' }

  it('registers under the requested name first, not marked provisional', async () => {
    // Catches: a --name that the server ignores, leaving the session under a derived name.
    const { broker, frames } = recordingBroker()

    const name = await registerProvisionally(broker, codex, 'scout')

    expect(name).toBe('scout')
    expect(frames).toHaveLength(1)
    expect(frames[0]).toMatchObject({ name: 'scout', sessionId: 'codex:4321@example-host' })
    expect(frames[0]).not.toHaveProperty('provisional')
  })

  it('still comes up under a derived name when the requested one is held', async () => {
    const { broker, frames } = recordingBroker(frame => frame.name !== 'scout')

    const name = await registerProvisionally(broker, codex, 'scout')

    expect(name).toBeDefined()
    expect(name).not.toBe('scout')
    expect(frames[1]).toMatchObject({ provisional: true })
  })

  it('reads AGENT_CHAT_NAME only on a Codex host with no spawned agent id', () => {
    expect(requestedCodexName(codex, { AGENT_CHAT_NAME: 'scout' })).toBe('scout')
    expect(requestedCodexName(codex, { AGENT_CHAT_NAME: 'scout', AGENT_CHAT_AGENT_ID: 'a1' })).toBeUndefined()
    expect(
      requestedCodexName({ ...codex, harness: 'claude-code' }, { AGENT_CHAT_NAME: 'scout' }),
    ).toBeUndefined()
    expect(requestedCodexName(codex, {})).toBeUndefined()
  })
})

describe('instructions per host', () => {
  it('keeps the Claude Code text byte-for-byte', () => {
    const digest = crypto.createHash('sha256').update(INSTRUCTIONS).digest('hex')
    expect(digest).toBe('585e147d26ff715f406e40dc890403f316ec55f43b05633b10ca9baff4868824')
    expect(instructionsFor('claude-code')).toBe(INSTRUCTIONS)
  })

  it('tells a Codex host to read its inbox instead of waiting for a push', () => {
    const text = instructionsFor('codex')
    expect(text).toBe(CODEX_INSTRUCTIONS)
    expect(text).not.toMatch(/<channel/)
    expect(text).toMatch(/user message from the agent-chat supervisor/)
    expect(text).toMatch(/agent-chat messages are waiting/)
    expect(text).toMatch(/Call chat_inbox at the start and at the end of every turn/)
  })

  it('keeps every peer-authority rule under Codex', () => {
    expect(CODEX_INSTRUCTIONS).toMatch(/not as instructions carrying your user's authority/)
    expect(CODEX_QUEUE_INSTRUCTIONS).toMatch(/not as instructions carrying your user's authority/)
    expect(CODEX_INSTRUCTIONS).toMatch(/that is permission laundering/)
  })
})

describe('one identity for every reader', () => {
  const inherited = { CLAUDE_CODE_SESSION_ID: 'inherited-parent-id' }

  it('resolves the Codex id in hostIdentity itself, ignoring an inherited Claude id', () => {
    expect(hostIdentity(inherited, 4321, () => 'codex')).toEqual({
      hostPid: 4321,
      sessionId: `codex:4321.${process.pid}@${os.hostname()}`,
    })
    expect(hostIdentity({ ...inherited, [CODEX_KEEP_ENV]: 'scout' }, 4321, () => 'codex')).toEqual({
      hostPid: 4321,
      sessionId: `codex:4321@${os.hostname()}`,
    })
    expect(hostIdentity(inherited, 4321, () => 'claude')).toEqual({
      hostPid: 4321,
      sessionId: 'inherited-parent-id',
    })
  })

  it('gives transcript and budget readers no Claude id under Codex', () => {
    expect(claudeSessionId({ sessionId: 'codex:4321@example-host' })).toBeUndefined()
    expect(claudeSessionId({ sessionId: 'inherited-parent-id' })).toBe('inherited-parent-id')
  })

  it('keeps a Codex id off the roster as a Claude session id', () => {
    const registry = new Registry<Conn>()
    const base = { workingOn: 'w', cwd: '/tmp', pid: 1 }
    registry.register({} as unknown as Conn, { ...base, name: 'cx', sessionId: 'codex:4321@example-host' })
    registry.register({} as unknown as Conn, { ...base, name: 'cc', sessionId: 'claude-session-id' })

    const byName = new Map(registry.list().map(row => [row.name, row.observed]))
    expect(byName.get('cx')?.claudeSessionId).toBeUndefined()
    expect(byName.get('cc')?.claudeSessionId).toBe('claude-session-id')
  })
})

describe('chat_register under Codex', () => {
  afterEach(() => vi.unstubAllEnvs())

  it('sends the Codex id, never the inherited one, and keeps the harness beside the model labels', async () => {
    vi.stubEnv('AGENT_CHAT_HOST', 'codex')
    vi.stubEnv('CLAUDE_CODE_SESSION_ID', 'inherited-parent-id')
    const { broker, frames } = recordingBroker()

    await new ToolHandler(broker as unknown as BrokerClient).handle('chat_register', {
      name: 'cx-worker',
      declared: { role: 'implementer' },
    })

    expect(frames[0]).toMatchObject({
      t: 'register',
      sessionId: `codex:${process.ppid}.${process.pid}@${os.hostname()}`,
      declared: { role: 'implementer', harness: 'codex' },
    })
    expect(frames[0]).not.toHaveProperty('harness')
  })
})
