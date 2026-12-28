import type {
  ClosedItem,
  CursoredMessage,
  DecidedItem,
  DeliveredMessage,
  EventKind,
  QueueItem,
  ServiceAnswer,
  StoredMessage,
} from '../protocol.js'
import type { StoredHandoff } from './handoffs.js'

/**
 * CC-1550: which event rows count as the owner's word to a seat. A human message with a
 * `meta.source` was sent by the watchdog, Shepherd or the console, not the owner. Every
 * reader of this rule binds the single `?` to `HUMAN`.
 */
export const OWNER_CONTACT_SQL = `(kind IN ('answer', 'decided')
  OR (kind = 'message' AND actor = ? AND json_extract(meta, '$.source') IS NULL))`

/**
 * Which event rows show their actor started work with a peer; its own spawn row and a word to
 * the human do not. Every reader of this rule binds the single `?` to `HUMAN`.
 */
export const PEER_WORK_SQL = `(kind IN ('agent_spawned', 'message') AND target NOT IN (actor, ?))`

/**
 * The storage seam. Everything downstream of the broker depends on this
 * interface, never on the sqlite-backed `EventLog` that implements it today —
 * so re-hosting the log behind a service is a matter of adding a second
 * implementation, not of chasing `node:sqlite` through the call graph.
 */

export interface AppendInput {
  kind: EventKind
  actor: string
  target?: string
  msgId?: string
  ref?: string
  body?: string
  meta?: Record<string, string>
}

/** An endorsement request awaiting the human, as stored when it was composed. */
export interface OpenEndorsement {
  composer: string
  recipient: string
  /** CC-420: absent on requests written before it, or to a recipient with no durable identity. */
  recipientAgentId?: string
  text: string
  at: number
}

/**
 * One relayed permission prompt that can still be answered (CC-96).
 *
 * `session` is the only session whose host will accept the verdict, since the
 * request id is meaningful in that process alone. `toolName` is carried so a
 * verdict can be logged as what it actually permitted.
 */
export type OpenApproval =
  | { source: 'channel'; session: string; requestId: string; toolName: string }
  /** CC-144: raised by a PermissionRequest hook; the verdict goes to the hook's connection, not the session's. */
  | { source: 'hook'; session: string; toolName: string }

/** A decider's answer to one question, with the human answer that overruled it (autonomy slice 3). */
export type Decision = DecidedItem['decision'] & { overruledBy?: string }

/**
 * A log row in the shape the agent fold consumes: decoded `meta`, camelCase, and
 * no `id`. Deliberately not the sqlite `Row` — nothing downstream of the fold
 * should depend on the storage schema.
 */
export interface AgentEventRow {
  kind: EventKind
  ts: number
  actor: string
  target: string | null
  msgId: string | null
  ref: string | null
  body: string | null
  meta: Record<string, string>
}

/**
 * An `AgentEventRow` with the log id that ordered it.
 *
 * The id is deliberately absent from `AgentEventRow` — the agent fold is a pure
 * function over content and has no business knowing storage order. The SSE tail
 * is the opposite case: there the id IS the contract, because it becomes the
 * frame's `id:` and therefore the browser's resume cursor.
 */
export interface LoggedEventRow extends AgentEventRow {
  id: number
}

export interface EventStore {
  append(input: AppendInput): { id: number; msgId: string }

  /** The only way to get a new msg_id: a draw no row holds as `msg_id` or `ref` (CC-1188). */
  mintMsgId(): string

  /** Everything addressed to `name`, oldest first. */
  inboxFor(name: string, limit: number): DeliveredMessage[]

  /**
   * The same inbox, but only what landed after `afterId`, oldest first.
   *
   * The read a watcher resumes from (CC-73). `inboxFor` cannot serve it: a
   * poller needs to know which rows are NEW since it last looked, and a
   * newest-N window answers a different question — it re-reports what was
   * already seen and silently drops anything that arrived faster than N.
   */
  inboxRowId(name: string, msgId: string): number | undefined
  inboxSince(name: string, afterId: number, limit: number): CursoredMessage[]

  /** CC-1486: which of `msgIds` an `inbox_shown` receipt for `name` already names. */
  shownMsgIds(name: string, msgIds: string[], sinceTs: number): Set<string>

  /** One message row by msg_id, with `from` and `provenance` as stored (CC-1557). */
  messageById(msgId: string): StoredMessage | undefined

  /** Position of any row by msg_id, for a cursor a caller holds as a msg_id. */
  rowIdOf(msgId: string): number | undefined

  /** Answers and dismissals of label `name`'s service questions after row `afterId`, oldest first (CC-169). */
  answersFor(name: string, afterId: number, limit: number): ServiceAnswer[]

  /** Everything one session did or had done to it, newest last. */
  activityFor(name: string, limit: number): QueueItem[]

  /** The newest direct message `from` sent at or after `since`, optionally only those to `to` (CC-133). */
  lastMessageFrom(from: string, opts: { to?: string; since: number }): QueueItem | undefined

  /** Whether `from` sent any of `to` a message opening with `Status:` or `Verdict:` at or after `since` (CC-266). */
  hasStatusReport(from: string, to: readonly string[], since: number): boolean

  /** CC-747: `hasStatusReport`, or a Status or Verdict marker anywhere in a message; for the exit notice only. */
  hasReportMarker(from: string, to: readonly string[], since: number): boolean

  /** The newest of those reports, for the completion hook's facts (CC-763). */
  lastStatusReport(from: string, to: readonly string[], since: number): QueueItem | undefined

  /** When the newest `kind` row about agent `ref` was written, if any (CC-266). */
  lastAgentEventAt(ref: string, kind: EventKind): number | undefined
  /** TP-4341: when a broker first ran with the integrity ledger wired; undefined before that. */
  integrityWiredSince(): number | undefined
  /** TP-4341: the newest quarantine recorded for `agentId` since the human last resumed it. */
  quarantineOnRecord(agentId: string): { file: string; field: string } | undefined

  /** Whether the human, or the decider for it, answered or wrote to `name` at or after `since` (CC-1552). */
  humanContactSince(name: string, since: number): boolean

  /** Whether `name` spawned an agent or wrote to a peer at or after `since`, so it expects replies. */
  startedPeerWorkSince(name: string, since: number): boolean

  /**
   * Where `name` went dark: its unanswered `deregistered` row or, if an older register was never
   * closed, the episode its first held row recorded, else the log's opening.
   */
  darkSince(name: string): { id: number; at: number } | undefined

  /** Whether the dark-seat hold wrote a message to `name` after log id `afterId` (CC-345). */
  hasHeldSince(name: string, afterId: number): boolean

  /** Open items for the human: addressed to them and not yet answered or dismissed. */
  humanQueue(): QueueItem[]

  /** Open plain notices and messages to the human written at or before `cutoff` (CC-811), oldest first. */
  agedOutCandidates(cutoff: number): string[]

  /** Open, undecided questions a session asked (CC-1777), oldest first; one reopened before is never listed again. */
  staleAskerCandidates(): QueueItem[]

  /** When `name` last wrote any row. */
  lastSeenAt(name: string): number | undefined

  /** Questions closed as `stale-asker` and not reopened, latest close first. */
  staleAskerClosed(): ClosedItem[]

  /** How many items of one kind this session has outstanding, for budgeting. */
  openCount(actor: string, kind: EventKind): number

  /** Same budget, but by durable agent identity rather than by name. */
  openCountByAgent(agentId: string, kind: EventKind): number

  /** The stored text of a still-open endorsement request, with composer and recipient. */
  openEndorsement(msgId: string): OpenEndorsement | undefined

  /** A still-open approval request, with who is blocked on it. Channel rows age out; hook rows do not. */
  openApproval(msgId: string): OpenApproval | undefined

  /** Whether `msgId` names an approval request, whatever its age, meta or state (CC-831). */
  isApprovalRequest(msgId: string): boolean

  /** The questions this session still has outstanding, not just how many. */
  openQuestions(actor: string): QueueItem[]

  /** CC-1089: answers and decisions to `refs` written after row `afterId`, oldest first. */
  answersTo(refs: string[], afterId: number): DeliveredMessage[]

  /** CC-1140: answers and decisions to `name`'s own questions after row `afterId`, from the identity that asked. */
  answersToAskerSince(name: string, afterId: number, agentId?: string): DeliveredMessage[]

  /** Peer traffic that landed in `name`'s inbox since `since`. */
  inboxCountSince(name: string, since: number): number

  /** CC-524: handoffs since `since` whose teleport went through and whose text nobody has read, newest first. */
  undeliveredHandoffs(since: number): StoredHandoff[]

  /** An open `question` nobody has decided yet: the only thing a decider may answer. */
  undecidedQuestion(msgId: string): QueueItem | undefined

  /** The decider's answer to `questionId`, and the human answer that overruled it, if any. */
  decisionFor(questionId: string): Decision | undefined

  /** Decisions from the last 24 hours the human has neither overruled nor dismissed, oldest first. */
  decidedQueue(): DecidedItem[]

  /** The session that raised `msgId`, so an answer knows where to go back to. */
  authorOf(msgId: string): string | undefined

  isOpen(msgId: string): boolean

  /** Every row that bears on an agent identity, oldest first. */
  agentEvents(): AgentEventRow[]

  /** The rows `agentEvents` would group under `agentId`, oldest first. */
  agentEventsFor(agentId: string): AgentEventRow[]

  /** CC-601: the ids of spawn rows recording `sessionId`, oldest first, read from an index. */
  agentIdsForSession(sessionId: string): string[]

  history(limit: number): QueueItem[]

  /**
   * Rows with `id > afterId`, oldest first, at most `limit` of them.
   *
   * The one read the SSE tail needs. A reconnecting browser sends back the last
   * frame id it saw and this returns exactly what it missed, in the order it was
   * written. Bounded on purpose: an unbounded replay is how a browser left open
   * overnight ends up re-reading the whole log in one burst.
   */
  since(afterId: number, limit: number): LoggedEventRow[]

  /** The highest id in the log, or 0 when it is empty. */
  latestId(): number

  close(): void
}
