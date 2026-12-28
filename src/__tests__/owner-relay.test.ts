import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { BrokerCore, type Conn } from '../broker/core.js'
import { EventLog } from '../broker/event-log.js'
import { Registry } from '../broker/registry.js'
import { SocketServer } from '../broker/socket.js'
import type { ClientMessage } from '../protocol.js'

/**
 * CC-1778: a relay of an answer the owner already gave is news. Readers of the queue count a
 * `needs-grant` or `ready-to-merge` row as an approval, so the relay must carry no item kind.
 */

let home: string

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-chat-owner-relay-'))
  process.env.AGENT_CHAT_HOME = home
})

afterEach(() => {
  delete process.env.AGENT_CHAT_HOME
  fs.rmSync(home, { recursive: true, force: true })
})

function setup(): { core: BrokerCore; send: (msg: ClientMessage) => void } {
  const core = new BrokerCore(() => undefined, {
    events: new EventLog(path.join(home, 'events.db')),
    registry: new Registry<Conn>(),
  })
  const emitter = new EventEmitter()
  const conn = Object.assign(emitter, { write: () => true }) as unknown as Conn
  new SocketServer(core).onConnection(conn)
  return { core, send: msg => emitter.emit('data', JSON.stringify(msg) + '\n') }
}

const RELAY = 'Owner decision on question abc123: YES'
const rows = (core: BrokerCore) => core.events.humanQueue().map(i => [i.kind, i.meta.kind])

describe('a relayed owner decision', () => {
  it("an 'Owner decision on question' relay is not counted as approve", () => {
    const { core, send } = setup()
    send({ t: 'register', name: 'relay', workingOn: 'testing', cwd: '/tmp', pid: 1 })

    send({ t: 'notify', text: RELAY, kind: 'needs-grant' })
    send({ t: 'ask', text: RELAY, kind: 'ready-to-merge' })

    expect(rows(core)).toEqual([
      ['notice', undefined],
      ['notice', undefined],
    ])
  })

  it('files a relay from a service label as a notice too', () => {
    const { core, send } = setup()

    send({ t: 'service_ask', as: 'relay-script', text: RELAY, kind: 'needs-grant' })

    expect(rows(core)).toEqual([['notice', undefined]])
  })

  it('keeps the item kind of an ask that only mentions an owner decision', () => {
    const { core, send } = setup()
    send({ t: 'register', name: 'relay', workingOn: 'testing', cwd: '/tmp', pid: 1 })

    send({ t: 'ask', text: 'Do we need an owner decision on question abc123?', kind: 'needs-grant' })

    expect(rows(core)).toEqual([['question', 'needs-grant']])
  })
})
