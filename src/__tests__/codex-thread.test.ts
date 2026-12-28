import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import type { Identity } from '../client/broker-client.js'
import { codexThreadDir } from '../paths.js'
import type { ClientMessage, ServerMessage } from '../protocol.js'
import {
  adoptCodexThread,
  codexSpoolDirs,
  codexThreadBinder,
  setQueued,
  type ThreadBinderDeps,
} from '../server/codex-thread.js'
import { sessionHost, setCodexThread } from '../server/host.js'
import { codexInboxSpoolDir, codexThreadSpoolDir, resolveInboxSpool } from '../server/inbox-spool.js'
import { serveTools } from '../server/index.js'
import type { ToolHandler } from '../server/tools.js'

/** CC-1765: one identity and one spool per Codex thread. Every pid, name and id is made up. */

const HOST_PID = 71_001
/** Above every kernel's pid limit, so never alive. */
const DEAD_PID = 2 ** 30
const THREAD_A = '01a00000-0000-7000-8000-00000000000a'
const THREAD_B = '01a00000-0000-7000-8000-00000000000b'

const derived: Identity = {
  name: 'demo',
  workingOn: 'unregistered session in /demo',
  cwd: '/demo',
  pid: 1,
  provisional: true,
}

afterEach(() => {
  setCodexThread(undefined)
  fs.rmSync(path.dirname(codexThreadDir(0)), { recursive: true, force: true })
})

const writeOwner = (mcpPid: number, threadId?: string, hostPid = HOST_PID): void => {
  fs.mkdirSync(codexThreadDir(mcpPid), { recursive: true })
  fs.writeFileSync(
    path.join(codexThreadDir(mcpPid), 'owner.json'),
    JSON.stringify({ mcpPid, hostPid, threadId }),
  )
}

describe('the session id of an unsupervised Codex', () => {
  it('names the MCP process until the thread is known, then the thread', () => {
    const at = (threadId?: string) =>
      sessionHost('codex', { hostPid: 4321 }, 'example-host', { mcpPid: 99, threadId }).sessionId

    expect(at()).toBe('codex:4321.99@example-host')
    expect(at(THREAD_A)).toBe(`codex:${THREAD_A}`)
  })
})

describe('the spool directory of an unsupervised Codex', () => {
  it('differs for two servers of one Codex process', () => {
    // Catches: keying the spool on hostPid.
    const dirFor = (mcpPid: number) =>
      resolveInboxSpool({ agentId: undefined, env: {}, hostPid: HOST_PID, harness: 'codex', mcpPid })

    expect(dirFor(501)).toBe(codexThreadSpoolDir(501))
    expect(dirFor(502)).not.toBe(dirFor(501))
  })

  it('starts empty on a reused pid, clears dead servers and keeps live ones', () => {
    // Catches: a new session reading a killed one's messages, or a start that wipes a sibling.
    for (const pid of [process.pid, DEAD_PID, process.ppid]) {
      writeOwner(pid)
      fs.writeFileSync(path.join(codexThreadDir(pid), 'left'), '')
    }

    adoptCodexThread(HOST_PID, new EventEmitter())

    expect(fs.existsSync(path.join(codexThreadDir(process.pid), 'left'))).toBe(false)
    expect(fs.existsSync(codexThreadDir(DEAD_PID))).toBe(false)
    expect(fs.existsSync(path.join(codexThreadDir(process.ppid), 'left'))).toBe(true)
  })
})

describe('the spools a Codex hook may announce', () => {
  const [mine, other] = [process.pid, process.ppid]

  it('is its own thread among several, and none when the thread is unknown', () => {
    // Catches: a Stop hook blocking one thread's turn for messages only another can read.
    writeOwner(mine, THREAD_A)
    writeOwner(other, THREAD_B)

    expect(codexSpoolDirs(HOST_PID, THREAD_A)).toEqual([codexThreadSpoolDir(mine)])
    expect(codexSpoolDirs(HOST_PID, undefined)).toEqual([])
  })

  it('is the only thread server there is, though no call has named its thread', () => {
    writeOwner(mine)

    expect(codexSpoolDirs(HOST_PID, THREAD_A)).toEqual([codexThreadSpoolDir(mine)])
  })

  it('is none while the queue delivers it, and the spool again once a try failed', () => {
    // Catches: a notice for a message that also arrives as its own turn, or none at all while the queue fails.
    writeOwner(mine, THREAD_A)

    setQueued(true)
    expect(codexSpoolDirs(HOST_PID, THREAD_A)).toEqual([])
    setQueued(false)
    expect(codexSpoolDirs(HOST_PID, THREAD_A)).toEqual([codexThreadSpoolDir(mine)])
  })

  it('is none from the binding on', async () => {
    // Catches: the hook announcing a message between its push and the first delivery.
    adoptCodexThread(HOST_PID, new EventEmitter())
    const { bind } = harness(derived, undefined, HOST_PID)

    await bind(THREAD_A)

    expect(codexSpoolDirs(HOST_PID, THREAD_A)).toEqual([])
  })

  it('is the pid spool when no live thread server belongs to this Codex', () => {
    // Catches: hooks under `codex run` going silent, or reading a dead or foreign server's spool.
    writeOwner(DEAD_PID, THREAD_A)
    writeOwner(other, THREAD_A, HOST_PID + 1)

    expect(codexSpoolDirs(HOST_PID, THREAD_A)).toEqual([codexInboxSpoolDir(HOST_PID)])
  })
})

/** A client that holds registrations the way BrokerClient does, over a broker that accepts them. */
function harness(held: Identity | undefined, reclaim?: string, hostPid?: number) {
  const sent: ClientMessage[] = []
  const names: string[] = []
  const left: (string | undefined)[] = []
  let current = held
  const deps: ThreadBinderDeps = {
    broker: {
      request: async message => {
        sent.push(message)
        if (message.t === 'list')
          return {
            t: 'list_result',
            sessions: [{ name: reclaim, workingOn: 'the original work' }],
          } as unknown as ServerMessage
        if (message.t === 'register') current = message
        return { t: 'register_result', ok: true } as ServerMessage
      },
      heldRegistration: () => current,
      holdRegistration: identity => void (current = identity),
      leave: async () => {
        left.push(current?.name)
        current = undefined
      },
    },
    hostPid,
    readopt: async () => reclaim,
    onRegistered: name => void names.push(name),
  }
  return { bind: codexThreadBinder(deps), sent, names, left, held: () => current }
}

describe('binding a session to its thread', () => {
  it('registers once for parallel first calls, under the current name', async () => {
    // Catches: unserialised binds, which register twice.
    const { bind, sent, names } = harness(derived)

    await Promise.all([bind(THREAD_A), bind(THREAD_A.toUpperCase()), bind(THREAD_A)])

    expect(sent).toEqual([{ t: 'register', ...derived, sessionId: `codex:${THREAD_A}` }])
    expect(names).toEqual(['demo'])
  })

  it('replays the reclaimed name, not the derived one, after a reconnect', async () => {
    // Catches: a readopt the client does not hold, which a broker restart would undo.
    const { bind, names, held } = harness(derived, 'scout')

    await bind(THREAD_A)

    expect(names).toEqual(['scout'])
    expect(held()).toMatchObject({
      name: 'scout',
      workingOn: 'the original work',
      sessionId: `codex:${THREAD_A}`,
    })
    expect(held()).not.toHaveProperty('provisional')
  })

  it('keeps a requested or chosen name instead of reclaiming an older one', async () => {
    const { provisional: _derived, ...chosen } = derived
    const { bind, names } = harness({ ...chosen, name: 'picked' }, 'scout')

    await bind(THREAD_A)

    expect(names).toEqual(['picked'])
  })

  it('binds again when a later call names another thread', async () => {
    // Catches: a binding that is taken once and then never moves.
    const { bind, held } = harness(derived)

    await bind(THREAD_A)
    await bind(THREAD_B)

    expect(held()?.sessionId).toBe(`codex:${THREAD_B}`)
  })

  it('does nothing without a thread id it can trust', async () => {
    const { bind, sent } = harness(derived)

    for (const id of [undefined, '', 'thread-1', 7]) await bind(id)

    expect(sent).toEqual([])
  })
})

describe('a tool call from a sub-agent thread', () => {
  it('gives up the derived registration once, and binds nothing', async () => {
    // Catches: registering the child under its own thread id, and leaving again on every call.
    const { bind, sent, left } = harness(derived)

    const callers = await Promise.all([bind(THREAD_B, THREAD_A), bind(THREAD_B, THREAD_A)])

    expect(callers).toEqual(['subagent', 'subagent'])
    expect(left).toEqual(['demo'])
    expect(sent).toEqual([])
  })

  it('removes the spool, so a hook never takes the child for the only thread there is', async () => {
    // Catches: a parent whose hook goes by the child's spool.
    adoptCodexThread(HOST_PID, new EventEmitter())
    const { bind } = harness(derived, undefined, HOST_PID)

    await bind(THREAD_B, THREAD_A)

    expect(fs.existsSync(codexThreadDir(process.pid))).toBe(false)
  })

  it('leaves the main thread registered when one server carries both', async () => {
    // Catches: a child's call that takes its parent off the bus or moves the binding.
    const { bind, left, held } = harness(derived)
    await bind(THREAD_A, THREAD_A)

    expect(await bind(THREAD_B, THREAD_A)).toBe('subagent')

    expect(left).toEqual([])
    expect(held()?.sessionId).toBe(`codex:${THREAD_A}`)
  })

  it('is a main thread when the session id is missing, malformed or its own', async () => {
    // Catches: hiding a main thread of a Codex that sends no such signal.
    for (const session of [undefined, '', 'session-1', 7, THREAD_A.toUpperCase()]) {
      setCodexThread(undefined)
      const { bind, left, held } = harness(derived)

      expect(await bind(THREAD_A, session)).toBe('main')

      expect(left).toEqual([])
      expect(held()?.sessionId).toBe(`codex:${THREAD_A}`)
    }
  })
})

describe('a tool call that names its thread', () => {
  it('waits for the binding, and still runs when the broker refuses it', async () => {
    // Catches: running the tool first, and a failed binding that costs the call.
    const order: string[] = []
    const failing = codexThreadBinder({
      broker: {
        request: async () => {
          order.push('register')
          throw new Error('broker away')
        },
        heldRegistration: () => derived,
        holdRegistration: () => undefined,
        leave: async () => undefined,
      },
      hostPid: undefined,
      readopt: async () => undefined,
      onRegistered: () => undefined,
    })
    const handler = {
      handle: async () => {
        order.push('tool')
        return { content: [] }
      },
    } as unknown as ToolHandler
    const server = new Server({ name: 'agent-chat', version: '0' }, { capabilities: { tools: {} } })
    serveTools(server, handler, failing)
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
    await server.connect(serverSide)
    const client = new Client({ name: 'codex-stand-in', version: '0' })
    await client.connect(clientSide)

    await client.callTool({ name: 'chat_list', arguments: {}, _meta: { threadId: THREAD_A } })

    expect(order).toEqual(['register', 'tool'])
  })
})
