import type { AgentLog } from '../agents/identity.js'
import type { AgentIdentity } from '../protocol.js'
import type { AgentEventRow, EventStore } from './event-store.js'
import { strandedPredecessor } from './stranded-predecessor.js'

/** CC-1552: why a connected session's peer mail and lifecycle events are logged to its inbox and not pushed. */
export type PushHold = 'retired' | 'parked'

const lastIndexOf = (rows: readonly AgentEventRow[], kind: AgentEventRow['kind']): number =>
  rows.findLastIndex(row => row.kind === kind)

/** `agent park` removed its tree and no `agent resume` has re-created it since. */
const treeParked = (rows: readonly AgentEventRow[]): boolean =>
  lastIndexOf(rows, 'isolation_parked') > lastIndexOf(rows, 'agent_resumed')

/**
 * A successor of a `reason: park` teleport waits on the human (CC-135) until the human
 * answers or writes to it, it is resumed, or it starts peer work. A prompt typed in its
 * pane reaches no event row, so spawning or messaging a peer is the broker's evidence.
 * Any peer message counts, a boot ack or a note to the decider included: its sender may be
 * owed a reply, and a hold would strand that reply. Work counts from the first attach, since
 * a broker restart attaches the same session again.
 */
function teleportParked(
  events: EventStore,
  identity: AgentIdentity,
  rows: readonly AgentEventRow[],
): boolean {
  const { teleportFrom, agentId, name } = identity
  if (teleportFrom === undefined || lastIndexOf(rows, 'agent_resumed') >= 0) return false
  const handoff = events
    .agentEventsFor(teleportFrom)
    .findLast(row => row.kind === 'agent_handoff' && row.meta.successor === agentId)
  if (handoff?.meta.reason !== 'park' || events.humanContactSince(name, handoff.ts)) return false
  const attached = rows.find(row => row.kind === 'agent_attached')
  return attached === undefined || !events.startedPeerWorkSince(name, attached.ts)
}

/** The hold on pushes to `agentId`'s session, if it has one; an unknown id is never held. */
export function pushHoldFor(events: EventStore, agents: AgentLog, agentId: string): PushHold | undefined {
  const identity = agents.get(agentId)
  if (identity === undefined) return undefined
  if (identity.state === 'retired')
    return strandedPredecessor(events, agents, agentId) ? undefined : 'retired'
  const rows = events.agentEventsFor(agentId)
  return treeParked(rows) || teleportParked(events, identity, rows) ? 'parked' : undefined
}
