import type { AgentIdentity } from '../protocol.js'
import type { AppendInput, EventStore } from './event-store.js'
import { logEvent } from './log.js'

/** CC-1777: the `meta.status` of the resolution that closes a question nobody is left to hear the answer to. */
export const STALE_ASKER = 'stale-asker'
export const ASKER_ABSENT_MS = 7 * 24 * 3_600_000
export const STALE_ASKER_SWEEP_MS = 15 * 60_000

interface StaleAskerTarget {
  readonly events: Pick<EventStore, 'staleAskerCandidates' | 'lastSeenAt'>
  readonly agents: { roster(opts: { includeRetired: boolean }): AgentIdentity[] }
  readonly registry: { connFor(name: string): unknown }
  isSeat(name: string): boolean
  append(input: AppendInput): unknown
}

/**
 * Why `name` will not hear an answer, or undefined while it still might. Retired means every identity that
 * held the name is: a teleport successor keeps it. A seat's name outlives its occupant, so only absence counts.
 */
function goneReason(
  core: StaleAskerTarget,
  roster: AgentIdentity[],
  name: string,
  now: number,
): string | undefined {
  if (core.registry.connFor(name) !== undefined) return undefined
  const holders = roster.filter(agent => agent.name === name)
  if (!core.isSeat(name) && holders.length > 0 && holders.every(agent => agent.state === 'retired'))
    return 'retired'
  return now - (core.events.lastSeenAt(name) ?? now) > ASKER_ABSENT_MS ? 'absent' : undefined
}

/** One sweep: closes every open question whose asker is gone. Returns the msg ids it closed. */
export function sweepStaleAskers(core: StaleAskerTarget, now = Date.now()): string[] {
  const candidates = core.events.staleAskerCandidates()
  if (candidates.length === 0) return []
  const roster = core.agents.roster({ includeRetired: true })
  const closed: string[] = []
  for (const { msgId, from } of candidates) {
    const reason = goneReason(core, roster, from, now)
    if (reason === undefined) continue
    core.append({
      kind: 'resolution',
      actor: 'broker',
      ref: msgId,
      body: STALE_ASKER,
      meta: { status: STALE_ASKER, reason },
    })
    closed.push(msgId)
  }
  return closed
}

/** Sweeps on an unref'd interval, never at start: sessions have not reconnected to a new broker yet. */
export function startStaleAskerSweep(core: StaleAskerTarget, intervalMs = STALE_ASKER_SWEEP_MS): () => void {
  const timer = setInterval(() => {
    try {
      sweepStaleAskers(core)
    } catch (err) {
      logEvent('stale_asker_sweep_failed', { reason: err instanceof Error ? err.message : String(err) })
    }
  }, intervalMs)
  timer.unref?.()
  return () => clearInterval(timer)
}
