import { describe, expect, it } from 'vitest'
import {
  HEARTBEAT_MS,
  MAX_REPLAY_ROWS,
  SSE_EVENT_NAMES,
  TOKEN_HEADER,
  type SseEventName,
} from '../api-contract.js'
import { EVENT_KINDS } from '../protocol.js'
import type { ClientMessage, EventKind, ServerMessage } from '../protocol.js'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { agentDir, agentsDir, cliEntry, profilesDir, tokenPath } from '../paths.js'
import type { HealthPayload, LifecycleHealth } from '../api-contract.js'
import { BrokerCore } from '../broker/core.js'
import { EventLog } from '../broker/event-log.js'
import { buildHttpApp } from '../broker/http.js'
import { SocketServer } from '../broker/socket.js'

/**
 * Step 2a freezes the API contract so steps 3, 4 and 5 can be built in parallel
 * against a shape nobody has to renegotiate. "Frozen" is only worth anything if
 * a change is noisy, so these tests exist to make the enumerations fail loudly
 * rather than drift — the SSE `event:` name IS the EventKind union, and adding a
 * kind without extending the contract is exactly the silent break 2a prevents.
 */

/** Compile-time assertion helper: fails to typecheck if the sets disagree. */
const expectAssignable = <T>(_value: T): void => undefined

/**
 * The kinds this contract was frozen against. A type-level guard would be inert:
 * tsconfig excludes `src/**\/__tests__/**` and vitest strips types without
 * checking them, so NO test file in this repo is typechecked. Anything that must
 * actually fail has to fail at runtime, which is why EVENT_KINDS is an array.
 */
const KINDS_AT_FREEZE = [
  'message',
  'broadcast',
  'question',
  'notice',
  'answer',
  'resolution',
  'approval_request',
  'registered',
  'deregistered',
  'route_failed',
  'agent_spawned',
  'agent_attached',
  'agent_detached',
  'agent_resumed',
  'agent_exited',
  'agent_retired',
  'isolation_allocated',
  'isolation_released',
  // CC-282, added through this test. Not a queue item and not subscribable; the log view renders it generically.
  'isolation_parked',
  'agent_spawn_refused',
  'verdict_refused',
  // Added deliberately for teleport (CC-20), following the process this test
  // asks for rather than routing around it. Both are handled by the two views:
  // the human queue does not carry them (QUEUE_KINDS is unchanged — a handoff is
  // a record, not something needing an answer), and the log view renders any
  // kind generically, truncating the body it prints, which matters because an
  // `agent_handoff` body is a whole document rather than a line.
  'agent_handoff',
  'agent_stood_down',
  // CC-22, added through this test rather than around it. Both views handle it:
  // the human queue DOES carry this one (unlike agent_handoff — an endorsement
  // request is precisely something needing an answer), and the log view renders
  // any kind generically. Not subscribable: its body is message content.
  'endorse_request',
  // Autonomy slice 3, added through this test. The human queue does NOT carry it
  // as an item needing an answer: it moves its question into queue_result's
  // `decided` audit section instead. The log view renders it generically. Not
  // subscribable: its body is an answer to someone's question.
  'decided',
  // CC-1056, added through this test. Written by seat tool hooks; the log view renders them generically. Not subscribable.
  'seat_blocked',
  'seat_unblocked',
  'seat_activity',
  // CC-1092, added through this test. A seat's denied pane question; rendered generically. Not subscribable.
  'seat_ask_denied',
  // CC-1455, added through this test. A print-mode session's inbox hook receipt; rendered generically. Not subscribable.
  'inbox_shown',
  // CC-1680, added through this test. Read receipts for chat_inbox and Codex delivery; rendered generically. Not subscribable.
  'inbox_read',
  'delivered_to_thread',
  // CC-1777, added through this test. The human undoing a stale-asker close; rendered generically. Not subscribable.
  'reopened',
]

describe('SSE event names cover every EventKind', () => {
  it('carries every event kind as a legal SSE event name', () => {
    for (const kind of EVENT_KINDS) {
      expect(SSE_EVENT_NAMES).toContain(kind)
    }
  })

  /**
   * The guard that matters. Adding a kind to protocol.ts without deciding what it
   * means for the SSE contract fails here — loudly, at runtime, naming the kind.
   * If this fails because you added a kind deliberately: check the Log and Queue
   * views handle it, then add it below.
   */
  it('has exactly the kinds this contract was frozen against', () => {
    expect([...EVENT_KINDS].sort()).toEqual([...KINDS_AT_FREEZE].sort())
  })

  it('reserves the two SSE names that are not event kinds', () => {
    expect(SSE_EVENT_NAMES).toContain('session_status')
    expect(SSE_EVENT_NAMES).toContain('reset')
    expect(SSE_EVENT_NAMES).toHaveLength(EVENT_KINDS.length + 2)
  })

  it('has no duplicate event names', () => {
    expect(new Set(SSE_EVENT_NAMES).size).toBe(SSE_EVENT_NAMES.length)
  })

  it('still types an event name as assignable', () => {
    const kind: EventKind = 'agent_spawned'
    expectAssignable<SseEventName>(kind)
  })
})

describe('agent protocol variants are on the wire type', () => {
  it('accepts the three new client messages', () => {
    expectAssignable<ClientMessage>({ t: 'spawn', name: 'scout', profile: 'reviewer', brief: 'look' })
    expectAssignable<ClientMessage>({ t: 'agents', includeRetired: true })
    expectAssignable<ClientMessage>({ t: 'retire', name: 'scout' })
    // CC-79: optional, so an older client still type-checks, and absent means
    // false — the safe direction, since the field only ever adds destruction.
    expectAssignable<ClientMessage>({ t: 'retire', name: 'scout', force: true })
  })

  it('accepts the two new server messages', () => {
    expectAssignable<ServerMessage>({ t: 'spawn_result', ok: true, agentId: 'a1b2c3d4', name: 'scout' })
    expectAssignable<ServerMessage>({ t: 'agents_result', agents: [] })
  })

  /**
   * agentId is the field that makes resume a re-attach rather than a fresh
   * registration, which is the hinge the whole agent-teams design turns on.
   */
  it('accepts register with and without the agent identity fields', () => {
    expectAssignable<ClientMessage>({ t: 'register', name: 'a', workingOn: 'w', cwd: '/', pid: 1 })
    expectAssignable<ClientMessage>({
      t: 'register',
      name: 'a',
      workingOn: 'w',
      cwd: '/',
      pid: 1,
      agentId: 'a1b2c3d4',
      termSessionId: 'w0t1p2',
    })
  })
})

describe('contract constants', () => {
  it('bounds SSE replay so an overnight tab cannot replay the whole log', () => {
    expect(MAX_REPLAY_ROWS).toBe(500)
  })

  it('heartbeats often enough to keep proxies and dead-peer detection healthy', () => {
    expect(HEARTBEAT_MS).toBe(25_000)
  })

  it('names the token header the dashboard and API both use', () => {
    expect(TOKEN_HEADER).toBe('X-Agent-Chat-Token')
  })
})

describe('agent-teams paths', () => {
  it('places agent state under the broker home, keyed by agent id', () => {
    expect(agentDir('a1b2c3d4')).toBe(`${agentsDir()}/a1b2c3d4`)
    expect(agentsDir().endsWith('/agents')).toBe(true)
    expect(profilesDir().endsWith('/profiles')).toBe(true)
  })

  /** §6.5 names this file ui.token; the dashboard route reads it by that name. */
  it('names the loopback token file ui.token', () => {
    expect(tokenPath().endsWith('/ui.token')).toBe(true)
  })

  /**
   * Regression: three call sites each resolved this differently and all three
   * produced `src/cli.js` — a file that has never existed — whenever the code ran
   * from the source tree. The failure surfaced as MODULE_NOT_FOUND inside a freshly
   * opened terminal window, about as far from the cause as it could land.
   *
   * Asserting the file EXISTS is the part that matters: `dist/` is the only
   * runnable entry, because our internal imports use the TS-ESM `.js` specifier
   * convention and Node's type stripping will not rewrite those to `.ts`.
   */
  it('resolves the CLI entry to a file that exists, from either tree', () => {
    expect(cliEntry().endsWith('/dist/cli.js')).toBe(true)
    expect(fs.existsSync(cliEntry())).toBe(true)
  })
})

/**
 * CC-118: relay parses `/health`, and the ledger shadow is off by default, so
 * `lifecycle` has to be optional and genuinely absent while the flag is off.
 */
describe('/health lifecycle', () => {
  function flagOffBroker(): { app: ReturnType<typeof buildHttpApp>; close: () => void } {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-chat-contract-'))
    const core = new BrokerCore(() => undefined, { events: new EventLog(path.join(dir, 'events.db')) })
    // No ledger connection: exactly what `startBroker` passes while `ledgerShadow` is off.
    const socketServer = new SocketServer(core, {})
    const lifecycle = socketServer.lifecycle()
    const app = buildHttpApp({ core, port: () => 7600, ...(lifecycle === undefined ? {} : { lifecycle }) })
    return {
      app,
      close: () => {
        socketServer.close()
        core.close()
        fs.rmSync(dir, { recursive: true, force: true })
      },
    }
  }

  it('lifecycle is optional and absent when the flag is off', async () => {
    const broker = flagOffBroker()

    const body = (await (
      await broker.app.fetch(new Request('http://127.0.0.1/health'))
    ).json()) as HealthPayload
    const route = await broker.app.fetch(new Request('http://127.0.0.1/api/lifecycle'))
    broker.close()

    expect('lifecycle' in body).toBe(false)
    expect(route.status).toBe(404)
  })

  it('carries the last verifier summary when one exists', async () => {
    const summary: LifecycleHealth = {
      checked_at: 1,
      shadow: 'on',
      divergences: { live_only_pre_shadow: 1 },
      unclassified: 0,
      shadow_errors: 0,
    }
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-chat-contract-'))
    const core = new BrokerCore(() => undefined, { events: new EventLog(path.join(dir, 'events.db')) })
    const app = buildHttpApp({
      core,
      port: () => 7600,
      lifecycle: {
        summary: () => summary,
        report: async () => ({ ...summary, items: [], unlisted_repos: [] }),
      },
    })

    const body = (await (await app.fetch(new Request('http://127.0.0.1/health'))).json()) as HealthPayload
    core.close()
    fs.rmSync(dir, { recursive: true, force: true })

    expect(body.lifecycle).toEqual(summary)
  })

  it('keeps /api/lifecycle behind the API token', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-chat-contract-'))
    const core = new BrokerCore(() => undefined, { events: new EventLog(path.join(dir, 'events.db')) })
    const report = async () => ({
      checked_at: 1,
      shadow: 'on' as const,
      divergences: {},
      unclassified: 0,
      shadow_errors: 0,
      items: [],
      unlisted_repos: [],
    })
    const app = buildHttpApp({
      core,
      port: () => 7600,
      token: 's3cret',
      lifecycle: { summary: () => undefined, report },
    })

    const res = await app.fetch(new Request('http://127.0.0.1/api/lifecycle'))
    core.close()
    fs.rmSync(dir, { recursive: true, force: true })

    expect(res.status).toBe(403)
  })
})
