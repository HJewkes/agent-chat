import { HUMAN, RESERVED_NAMES, type ClientMessage } from '../protocol.js'
import { shapeMeta } from '../inbox/item-shape.js'
import type { BrokerCore } from './core.js'
import { logEvent } from './log.js'
import { isOwnerRelay } from './owner-relay.js'

/**
 * Open questions one service label may hold. A service connection is
 * unregistered, so this bounds what any process on the machine can file; a
 * service such as the factory gate notifier has one question per open gate, and
 * several gates can be open at once.
 */
export const MAX_OPEN_SERVICE_QUESTIONS = 20

/**
 * Open service questions one connection may hold across every label. The
 * per-label cap alone lets one connection fill the queue by inventing labels.
 */
export const MAX_OPEN_SERVICE_ASKS_PER_CONNECTION = 50

const MAX_TEXT = 4000
const LABEL = /^[a-z0-9][a-z0-9._-]{0,47}$/

/** The `meta.source` every service question carries; the decider path refuses it. */
export const SERVICE_SOURCE = 'service'

/**
 * CC-1776: a label ending like this names one condition, such as `basement-disk-alarm`. It holds at most one
 * open row, a notice, which the next reading replaces and a clear reading closes.
 */
const ALARM_SUFFIX = '-alarm'

type ServiceAsk = Extract<ClientMessage, { t: 'service_ask' }>
export type ServiceAskOutcome = { ok: true; msgId?: string } | { ok: false; reason: string }

const isAlarm = (as: unknown): boolean => typeof as === 'string' && as.endsWith(ALARM_SUFFIX)

/**
 * Why `as` may not label a service question, or undefined when it may.
 *
 * A label that is a live session or a durable agent would put the question in
 * that agent's name, and answers to it would be pushed to whoever holds the name.
 */
function labelRefusal(core: BrokerCore, as: unknown): string | undefined {
  if (typeof as !== 'string' || !LABEL.test(as))
    return 'as must be a lowercase label of 1-48 characters: letters, digits, ".", "_" or "-"'
  if (RESERVED_NAMES.has(as)) return `"${as}" is a reserved name`
  if (core.registry.connFor(as) !== undefined) return `"${as}" is a connected session's name`
  if (core.agents.roster().some(agent => agent.name === as)) return `"${as}" names an agent in the roster`
  // An alarm replaces its own rows, so a backlog at the cap must not refuse the reading that clears it.
  if (!isAlarm(as) && core.events.openCount(as, 'question') >= MAX_OPEN_SERVICE_QUESTIONS)
    return `"${as}" already has ${MAX_OPEN_SERVICE_QUESTIONS} open questions; resolve or dismiss one first`
  return undefined
}

function textRefusal(text: unknown): string | undefined {
  if (typeof text !== 'string' || text.trim() === '') return 'text is empty'
  if (text.length > MAX_TEXT) return `text is longer than ${MAX_TEXT} characters`
  return undefined
}

/** Drops `held` ids the human has since closed, then says whether the connection is at its cap. */
function connectionRefusal(core: BrokerCore, held: Set<string>): string | undefined {
  for (const msgId of held) if (!core.events.isOpen(msgId)) held.delete(msgId)
  if (held.size < MAX_OPEN_SERVICE_ASKS_PER_CONNECTION) return undefined
  return `this connection already has ${MAX_OPEN_SERVICE_ASKS_PER_CONNECTION} open service questions; resolve or dismiss one first`
}

function closeAlarm(core: BrokerCore, label: string, status: 'superseded' | 'cleared'): void {
  for (const item of core.events.humanQueue()) {
    if (item.from !== label || item.meta.source !== SERVICE_SOURCE) continue
    core.append({ kind: 'resolution', actor: 'agent-chat', ref: item.msgId, body: status, meta: { status } })
  }
}

function clearAlarm(core: BrokerCore, label: string): ServiceAskOutcome {
  const refusal = labelRefusal(core, label)
  if (refusal) return { ok: false, reason: refusal }
  if (!isAlarm(label)) return { ok: false, reason: `only a label ending "${ALARM_SUFFIX}" can be cleared` }
  closeAlarm(core, label, 'cleared')
  return { ok: true }
}

/**
 * File a service question for the human. The caller has already established the
 * connection is unregistered; this checks the frame and writes the row. `held`
 * is the connection's own open asks, and gains the new one.
 */
export function fileServiceAsk(core: BrokerCore, msg: ServiceAsk, held: Set<string>): ServiceAskOutcome {
  if (msg.clear === true) return clearAlarm(core, msg.as)
  const reason = connectionRefusal(core, held) ?? labelRefusal(core, msg.as) ?? textRefusal(msg.text)
  if (reason) return { ok: false, reason }
  const alarm = isAlarm(msg.as)
  if (alarm) closeAlarm(core, msg.as, 'superseded')
  const news = alarm || isOwnerRelay(msg.text)
  const kind = news ? 'notice' : 'question'
  const { msgId } = core.append({
    kind,
    actor: msg.as,
    target: HUMAN,
    body: msg.text,
    // News keeps no item kind: one such as `decision` would make readers count it as waiting on the owner.
    meta: { ...shapeMeta(news ? { ...msg, kind: undefined } : msg), source: SERVICE_SOURCE },
  })
  logEvent('route', {
    kind,
    msgId,
    from: msg.as,
    to: HUMAN,
    delivered: true,
    recipients: [HUMAN],
    source: SERVICE_SOURCE,
  })
  held.add(msgId)
  return { ok: true, msgId }
}
