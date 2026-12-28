import type { AgentIdentity } from '../../protocol.js'
import type { AgentEventRow } from '../../broker/event-store.js'
import { logEvent } from '../../broker/log.js'
import { agentIdOf, launchedByBroker } from '../identity.js'

/**
 * TP-5768: one holder per policy seat, so a revive cannot produce a second steward. The name lease
 * (`AgentLog.nameHolder`) counts only identities the broker launched, which leaves two gaps: an
 * adopted (hand-started) holder does not block a spawn under its name, and a hand-started session
 * can register a seat name while the launched holder is detached. This closes both, behind a mode.
 *
 * Several unretired identities can share the name (a teleport in flight, or a second holder from
 * before `enforce`), so the guard first names one incumbent and judges every requester against it.
 */

export const SEAT_SINGLE_INSTANCE_MODES = ['off', 'shadow', 'enforce'] as const
export type SeatSingleInstanceMode = (typeof SEAT_SINGLE_INSTANCE_MODES)[number]

export type SingleInstanceRequest = 'spawn' | 'register-adopted' | 'register-agentId'

/** One unretired identity under the seat's name. Positions are indexes in the event log; -1 is never. */
export interface SeatClaim {
  agentId: string
  launched: boolean
  /** Live in the log, or bound to the name's connection. */
  attached: boolean
  provisional: boolean
  /** Its last attach; a teleport successor that has never attached stands on its predecessor's. */
  attachedAt: number
  /** The last time the broker launched it, by spawn or resume. */
  launchedAt: number
  /** The predecessor of a teleport successor that has never attached. */
  handoverFrom?: string | undefined
}

export interface SingleInstanceInput {
  name: string
  isPolicySeat: boolean
  claims: readonly SeatClaim[]
  request: SingleInstanceRequest
  /** The requester's own identity. */
  self?: string | undefined
}

export type SingleInstanceVerdict =
  { verdict: 'admit' } | { verdict: 'refuse'; reason: string; holder: string }

export function singleInstanceVerdict(input: SingleInstanceInput): SingleInstanceVerdict {
  if (!input.isPolicySeat) return { verdict: 'admit' }
  const holder = seatIncumbent(input.claims)
  if (holder === undefined || holder.agentId === input.self) return { verdict: 'admit' }
  if (input.self !== undefined && sharesHandover(input.claims, input.self, holder))
    return { verdict: 'admit' }
  return { verdict: 'refuse', reason: `seat name held by ${holder.agentId}`, holder: holder.agentId }
}

/** Until a teleport successor attaches, it and its predecessor are one holder: either end may register. */
function sharesHandover(claims: readonly SeatClaim[], self: string, holder: SeatClaim): boolean {
  if (holder.handoverFrom === self) return true
  return claims.find(c => c.agentId === self)?.handoverFrom === holder.agentId
}

/**
 * The one identity that holds the seat. The last to attach wins, since the registry lets only one
 * session hold a name at a time. An adopted identity that has detached cannot be resumed by the
 * broker, so it holds nothing by itself and yields to a launch made after its last attach.
 */
export function seatIncumbent(claims: readonly SeatClaim[]): SeatClaim | undefined {
  const launched = lastAttached(claims.filter(c => c.launched))
  if (launched === undefined) return lastAttached(claims.filter(c => c.attached))
  // As in `AgentLog.supersededBy`: a name derived from a directory is no claim on a launched agent's seat.
  const adopted = lastAttached(claims.filter(c => !c.launched && !c.provisional))
  if (adopted === undefined || launched.attachedAt > adopted.attachedAt) return launched
  return adopted.attached || adopted.attachedAt > launched.launchedAt ? adopted : launched
}

const lastAttached = (claims: readonly SeatClaim[]): SeatClaim | undefined =>
  claims.reduce<SeatClaim | undefined>(
    (best, claim) => (best === undefined || outranks(claim, best) ? claim : best),
    undefined,
  )

/** On a tie, the predecessor of an unfinished hand-over over its successor. */
const outranks = (claim: SeatClaim, best: SeatClaim): boolean =>
  claim.attachedAt === best.attachedAt
    ? best.handoverFrom === claim.agentId
    : claim.attachedAt > best.attachedAt

/** Every unretired identity under `name`, except one that failed to start, placed by its log rows. */
export function seatClaims(
  roster: readonly AgentIdentity[],
  name: string,
  boundId: string | undefined,
  rows: readonly AgentEventRow[],
): SeatClaim[] {
  const attaches = lastPositions(rows, ['agent_attached'])
  const launches = lastPositions(rows, ['agent_spawned', 'agent_resumed'])
  return roster
    .filter(a => a.name === name && a.state !== 'retired')
    .filter(a => !(a.state === 'exited' && a.exit?.failedToStart === true))
    .map(a => {
      const handoverFrom = attaches.has(a.agentId) ? undefined : a.teleportFrom
      return {
        agentId: a.agentId,
        launched: launchedByBroker(a),
        attached: a.state === 'live' || a.agentId === boundId,
        provisional: a.provisionalName === true,
        attachedAt: attaches.get(handoverFrom ?? a.agentId) ?? -1,
        launchedAt: launches.get(a.agentId) ?? -1,
        handoverFrom,
      }
    })
}

function lastPositions(
  rows: readonly AgentEventRow[],
  kinds: readonly AgentEventRow['kind'][],
): Map<string, number> {
  const positions = new Map<string, number>()
  rows.forEach((row, index) => {
    const id = kinds.includes(row.kind) ? agentIdOf(row) : null
    if (id !== null) positions.set(id, index)
  })
  return positions
}

/** The refusal reason under `enforce`; `shadow` logs what it would refuse and admits; `off` does nothing. */
export function singleInstanceRefusal(
  mode: SeatSingleInstanceMode,
  input: () => SingleInstanceInput,
): string | undefined {
  if (mode === 'off') return undefined
  const asked = input()
  const decided = singleInstanceVerdict(asked)
  if (decided.verdict === 'admit') return undefined
  if (mode === 'enforce') return decided.reason
  logEvent('seat_single_instance_would_refuse', {
    name: asked.name,
    holder: decided.holder,
    request: asked.request,
  })
  return undefined
}
