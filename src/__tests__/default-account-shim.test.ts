import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { planPath, readLaunchPlan } from '../agents/launch-files.js'
import { Supervisor } from '../agents/supervisor.js'
import { transcriptPath } from '../agents/transcript.js'
import type { LaunchPlan } from '../agents/types.js'
import { BrokerCore, type Conn } from '../broker/core.js'
import { EventLog } from '../broker/event-log.js'
import { Registry } from '../broker/registry.js'
import { autoAttach } from './broker-harness.js'
import type { AgentIdentity } from '../protocol.js'
import { startVerdictBroker } from './helpers/verdict-broker.js'

/**
 * CC-1770. A `claude` wrapper first on PATH may pick an account whenever `CLAUDE_CONFIG_DIR` is
 * unset. The real supervisor writes each plan, then the built `run-agent` launches it with a
 * stand-in for that wrapper, which reports the account claude would have started on.
 */

const CLI = path.join(import.meta.dirname, '..', '..', 'dist', 'cli.js')
const COUNTDOWN_MS = 1000

let root: string
let home: string
let bus: string
let shimDir: string
let picked: string
let explicit: string
let core: BrokerCore
let supervisor: Supervisor
let stopAutoAttach: () => void
let stopBroker: () => void

const seenFile = (): string => path.join(root, 'seen.txt')

function makeDir(...parts: string[]): string {
  const dir = path.join(root, ...parts)
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

function writeStandInShim(): void {
  const script = [
    '#!/bin/sh',
    `if [ -z "$CLAUDE_CONFIG_DIR" ] && [ "$CLAUDE_DEFAULT_PROFILE" != default ]; then`,
    `  CLAUDE_CONFIG_DIR='${picked}'`,
    'fi',
    `printf '%s' "\${CLAUDE_CONFIG_DIR:-default account}" > '${seenFile()}'`,
  ]
  fs.writeFileSync(path.join(shimDir, 'claude'), `${script.join('\n')}\n`, { mode: 0o755 })
}

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-chat-shim-'))
  home = makeDir('home')
  bus = makeDir('bus')
  shimDir = makeDir('shim')
  picked = makeDir('home', '.claude-profiles', 'picked')
  explicit = makeDir('home', '.claude-profiles', 'explicit')
  writeStandInShim()
  stopBroker = await startVerdictBroker(bus)
  vi.useFakeTimers()
  vi.spyOn(os, 'homedir').mockReturnValue(home)
  // The teleport signals an invented pid; report it already gone rather than reach a real process.
  vi.spyOn(process, 'kill').mockImplementation(() => {
    throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' })
  })
  process.env.AGENT_CHAT_HOME = bus
  process.env.AGENT_CHAT_ACTIVE_WORK_ROOT = path.join(root, 'active-work')
  core = new BrokerCore(() => undefined, {
    events: new EventLog(path.join(bus, 'events.db')),
    registry: new Registry<Conn>(),
  })
  stopAutoAttach = autoAttach(core)
  supervisor = new Supervisor(core, {
    countdownMs: COUNTDOWN_MS,
    argvReader: () => 'claude',
    launcherRunning: async () => false,
    seatTeleport: { autonomyRoot: root, now: () => new Date(), shepherd: async () => undefined },
    surface: {
      platform: 'linux',
      spawn: () => ({ pid: 4242, unref: () => undefined, once: () => undefined }),
    },
  })
})

afterEach(() => {
  stopAutoAttach()
  supervisor.close()
  vi.useRealTimers()
  vi.restoreAllMocks()
  stopBroker()
  delete process.env.AGENT_CHAT_HOME
  delete process.env.AGENT_CHAT_ACTIVE_WORK_ROOT
  fs.rmSync(root, { recursive: true, force: true })
})

/** Launches the stored plan as a surface does, and returns the account the stand-in started on. */
function accountLaunchedOn(agentId: string, env: Record<string, string> = {}): string {
  fs.rmSync(seenFile(), { force: true })
  const result = spawnSync(process.execPath, [CLI, 'run-agent', agentId], {
    encoding: 'utf8',
    input: '',
    env: { HOME: home, PATH: `${shimDir}:/usr/bin:/bin`, AGENT_CHAT_HOME: bus, ...env },
  })
  expect(result.status, result.stderr).toBe(0)
  return fs.readFileSync(seenFile(), 'utf8')
}

async function spawnAgent(account: { configDir?: string } = {}): Promise<AgentIdentity> {
  const result = await supervisor.spawn({
    name: 'scout',
    profile: 'explorer',
    brief: 'read the log',
    requestedBy: 'human',
    cwd: makeDir('work'),
    isolation: 'none',
    surface: 'headless',
    spawnerIsSession: true,
    ...account,
  })
  expect(result.ok, result.reason).toBe(true)
  return core.agents.get(result.agentId as string) as AgentIdentity
}

async function resumeExited(agent: AgentIdentity): Promise<void> {
  const exits = supervisor as unknown as { recordExit: (id: string, outcome: object) => Promise<void> }
  await exits.recordExit(agent.agentId, { code: 0, signal: null })
  const transcript = transcriptPath(agent.cwd, agent.sessionId, agent.configDir)
  fs.mkdirSync(path.dirname(transcript), { recursive: true })
  fs.writeFileSync(transcript, '{}\n')
  fs.rmSync(planPath(agent.agentId))
  const resumed = await supervisor.resume(agent.name)
  expect(resumed.ok, resumed.reason).toBe(true)
}

async function teleported(agent: AgentIdentity): Promise<string> {
  const subject = {
    agentId: agent.agentId,
    name: agent.name,
    cwd: agent.cwd,
    hostPid: 9999,
    host: os.hostname(),
    tags: [],
    subscriptions: [],
  }
  const result = await supervisor.teleport({ subject, handoff: 'carry on' })
  expect(result.ok, result.reason).toBe(true)
  await vi.advanceTimersByTimeAsync(COUNTDOWN_MS)
  return result.agentId as string
}

describe('launching on the default account with an account-picking claude first on PATH', () => {
  // Mutation caught: dropping withAccountPin from runAgentVerb starts this on `picked`.
  it('starts a spawned agent on the default account', async () => {
    const agent = await spawnAgent()

    expect(accountLaunchedOn(agent.agentId)).toBe('default account')
  })

  // Mutation caught: dropping configDirUnset from the resume plan sets CLAUDE_CONFIG_DIR to ~/.claude.
  it('starts a resumed agent on the default account', async () => {
    const agent = await spawnAgent()

    await resumeExited(agent)

    expect(readLaunchPlan(agent.agentId).args).toContain('--resume')
    expect(accountLaunchedOn(agent.agentId)).toBe('default account')
  })

  // Mutation caught: dropping configDirUnset from the successor plan sets CLAUDE_CONFIG_DIR to ~/.claude.
  it('starts a teleport successor on the default account', async () => {
    const agent = await spawnAgent()

    const successor = await teleported(agent)

    expect(successor).not.toBe(agent.agentId)
    expect(accountLaunchedOn(successor)).toBe('default account')
  })

  // Mutation caught: withAccountPin clearing CLAUDE_CONFIG_DIR for every plan starts this on the default account.
  it('starts an agent given an explicit config_dir on that account, with no pin', async () => {
    const agent = await spawnAgent({ configDir: explicit })

    expect(accountLaunchedOn(agent.agentId)).toBe(explicit)
  })
})

describe('launching a stored plan from a surface with its own environment', () => {
  const storePlan = (extra: Partial<LaunchPlan>): string => {
    const agentId = `agt-${path.basename(root)}`
    const plan = { agentId, bin: 'claude', args: [], cwd: root, env: {}, title: agentId, ...extra }
    fs.mkdirSync(path.dirname(planPath(agentId)), { recursive: true })
    fs.writeFileSync(planPath(agentId), JSON.stringify(plan))
    return agentId
  }

  // Mutation caught: reading only the launcher's CLAUDE_CONFIG_DIR, not unsetEnv, leaves the pin off here.
  it.each(['headless', 'tmux-window', 'iterm-pane', 'iterm-tab'] as const)(
    'uses the default account on %s though the surface carries another one',
    surface => {
      const agentId = storePlan({ surface, unsetEnv: ['CLAUDE_CONFIG_DIR'] })

      const seen = accountLaunchedOn(agentId, { CLAUDE_CONFIG_DIR: explicit, CLAUDE_DEFAULT_PROFILE: 'auto' })

      expect(seen).toBe('default account')
    },
  )

  // Mutation caught: spreading the plan's env after the pin lets the profile's value through.
  it('uses the default account though the agent profile names another default', () => {
    const agentId = storePlan({ env: { CLAUDE_DEFAULT_PROFILE: 'auto' }, unsetEnv: ['CLAUDE_CONFIG_DIR'] })

    expect(accountLaunchedOn(agentId)).toBe('default account')
  })

  // Mutation caught: pinning only on the unsetEnv marker leaves this older plan to the wrapper.
  it('uses the default account for a plan that records no account at all', () => {
    expect(accountLaunchedOn(storePlan({}))).toBe('default account')
  })
})
