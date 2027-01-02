import {
  SURFACE_NAMES as PACKAGE_SURFACE_NAMES,
  type SurfaceName as PackageSurfaceName,
} from '@titan-design/agent-surface'
import type { AgentProfile } from './agents/types.js'
import type { Records } from './leak-guard/integrity/record.js'
import type { PROTOCOL_TOO_OLD } from './protocol-version.js'

// Wire protocol between a session's MCP subprocess and the shared broker.
// Newline-delimited JSON over a unix socket.

/**
 * CC-881: a teleport successor for a session on another host, in host-neutral terms only. The
 * broker records the successor; the caller's MCP process builds the plan, every path, the env and
 * the MCP config from its OWN host, so nothing here names a binary, a directory or a variable.
 */
export interface RemoteLaunch {
  agentId: string
  sessionId: string
  name: string
  profile: RemoteProfile
  brief: string
  preamble: string
  /** CC-281: the predecessor was a human's own session, so its successor has no spawner to report to. */
  adopted?: true
  surface: PackageSurfaceName
  tags?: string[]
  subscriptions?: Subscription[]
  remoteControl?: boolean
  /** CC-951: carried channel targets; the caller's host checks each one before it reaches an argv. */
  channels?: string[]
  /** CC-951: carried permission mode, checked against the same allowlist on the caller's host. */
  permissionMode?: string
  anchor?: string
  /** CC-913: this landing's secret; the only proof a later `teleport_land_failed` came from the caller that armed it. */
  landToken?: string
  /** CC-951: launch now, not after the predecessor exits, and end it only on a later `endSelf` plan. */
  successorFirst?: true
  /** CC-951: set only for a host launcher, which has no predecessor of its own to take these from. */
  cwd?: string
  /** CC-951: the account the predecessor spent, which must exist on the launcher's machine. */
  configDir?: string
  /** CC-1059: a spawn on the default account, so the launching host runs it with CLAUDE_CONFIG_DIR unset. */
  configDirUnset?: true
  /** CC-1472: continue `sessionId` with `--resume` rather than mint it; set only by a host resume. */
  resume?: true
}

/** CC-951: what a host launcher checks on its own machine before a teleport ends anyone. */
export interface HostProbe {
  cwd: string
  configDir?: string
  surface: PackageSurfaceName
  /** CC-1472: the launcher also checks this session's transcript under `configDir` and `cwd`. */
  resumeSession?: string
}

/** CC-1646: which of a probe's paths a launcher found missing, so teleport can try its landing dir. */
export type HostProbeMissing = 'cwd' | 'configDir'

/** CC-1151: the jobs a `job_kick` frame may name; a closed set, so the frame selects and never configures. */
export const JOB_KICK_NAMES = ['burndown_tick', 'seats_watchdog', 'seats_heartbeat_check'] as const
export type JobKickName = (typeof JOB_KICK_NAMES)[number]

/** CC-951: a connected host launcher, as `hosts` lists it. */
export interface HostLauncherInfo {
  host: string
  platform: string
  surfaces: PackageSurfaceName[]
  connectedAt: number
  /** CC-1646: the landing dir its hello announced. */
  landing?: string
}

/** What a spawn, resume or retire answers with, and a remote spawn's placement (CC-1059) too. */
export interface SpawnResultFields {
  ok: boolean
  agentId?: string
  name?: string
  reason?: string
  /** CC-441: the surface refused to launch (iTerm2 down, not macOS), so a headless launch may still work. */
  code?:
    | 'surface_refused'
    | 'spawn_rate_limit'
    | 'machine_headless_limit'
    | 'machine_memory_floor'
    | 'machine_predicted_memory'
    | 'machine_predicted_cpu'
    | 'crash_looping'
    | 'machine_cpu_pressure'
    | 'machine_resource_headroom'
    | 'seat_budget_stop'
    | 'seat_spawn_overlap'
    | 'seat_hand_reserve'
    | 'seat_spawn_unprefixed'
    | 'reviewer_account_limit'
    | 'broker_draining'
    | 'harness_unsupported'
    | 'account_exhausted'
  /** CC-445: the machine guard's refusals clear as load drops, so the same spawn may be retried later. */
  retryable?: boolean
  /** CC-1179: set with `broker_draining`, the time until the drain lifts at its ttl. */
  retryAfterMs?: number
  warnings?: string[]
  /**
   * The profile's own deny list, echoed back on success. CC-29's finding:
   * a toolset-confined agent cannot report being stuck — the tool is absent
   * from its schema, not refused — so the only place this is knowable with
   * certainty is here, at spawn time, before the agent can fail silently.
   */
  disallowedTools?: string[]
  /** CC-126: set on any resume, so the caller is told whether a conversation actually came back. */
  transcript?: { path: string; found: boolean }
  /**
   * CC-1546: the account a worker spawn's rotation chose, with the seven_day readings it compared.
   * TP-4214: or a requested account's pick and its readings, set on a refusal too.
   */
  account?: string
  /** CC-151: the ref and commit a new worktree branch was cut from, so a coordinator can check it. */
  base?: { ref: string; sha: string }
  /** CC-1454: a keyed retry answered from the first resume's outcome; it did not launch again. */
  deduped?: boolean
  /** CC-1059: recorded, not launched: the requester launches this on `host`, then reports `spawn_launched`. */
  launch?: RemoteLaunch
  /** CC-1059: the host the agent launches on, when that is not the broker's. */
  host?: string
}

/** A profile without the fields that run something or set the environment on the caller's host. */
export type RemoteProfile = Omit<AgentProfile, 'env' | 'mcpServers' | 'warnings'>

export const SESSION_STATUSES = ['working', 'available', 'blocked'] as const

export type SessionStatus = (typeof SESSION_STATUSES)[number]

/**
 * Read from the session's own process. NEVER model-supplied — there is no tool
 * parameter that reaches any field here, the same discipline `provenance` and
 * `source` already follow. A peer reading these is reading a fact about where
 * that session is running, not a claim about it.
 */
/**
 * A live statement of intent: who is working where, and on what (CC-56).
 *
 * Scoped to a WORKTREE rather than a repository, because two worktrees of one
 * repo editing the same path are two branches, not a collision. Advisory
 * throughout — nothing intercepts a file write, so this records who got there
 * first rather than preventing anyone from arriving second.
 */
export interface SessionClaim {
  owner: string
  worktreePath: string
  repoPath?: string
  /** `worktree` owns everything in it; `files` owns the listed patterns. */
  kind: 'worktree' | 'files'
  patterns: string[]
  at: number
}

export interface ObservedPresence {
  /** `git rev-parse --abbrev-ref HEAD`. Absent on a detached HEAD or a non-repo. */
  gitBranch?: string
  /** `git rev-parse --show-toplevel`: the checkout this session is actually in. */
  worktreePath?: string
  /**
   * The repository the worktree belongs to, from `--git-common-dir` (CC-56).
   *
   * Distinct from `worktreePath` in exactly the case that matters: several
   * worktrees share one `repoPath`, and work in them is INDEPENDENT — the same
   * file edited in two of them is not a collision, it is two branches git
   * reconciles at merge. So claims scope by WORKTREE, while this answers "same
   * project", which is a different question and must not be conflated with it.
   */
  repoPath?: string
  /** True when that checkout is a linked worktree rather than the main one. */
  isLinkedWorktree?: boolean
  /**
   * Claude Code's OWN session id, which is what locates a session's transcript.
   *
   * Observed rather than declared, and that distinction is the whole reason it
   * belongs here: the MCP subprocess reads it from `CLAUDE_CODE_SESSION_ID` in
   * its own environment and puts it on the register frame. No model ever types
   * it, so no session can name someone else's transcript by claiming their id.
   *
   * Absent for a raw socket client and for anything Claude Code did not start.
   * `GET /api/transcript?sessionId=` takes exactly this value — without it on
   * the roster the transcript exists and nothing can address it.
   */
  claudeSessionId?: string
  /**
   * `CLAUDE_CONFIG_DIR`, and therefore WHICH CLAUDE ACCOUNT this session is
   * spending (CC-100).
   *
   * Observed for the same reason `claudeSessionId` is: the MCP subprocess reads
   * it from its own environment, so no session can claim to be on someone else's
   * account. It is also where that session's transcripts and status-cache live,
   * which is what makes a peer's budget findable at all when it is not on the
   * broker's own account. Absent means the default `~/.claude`.
   */
  configDir?: string
}

/**
 * Model-supplied. CLAIMS, NOT FACTS, and rendered as such.
 *
 * HUMAN DECISION (2026-07-30): an open bag, not a closed/validated field set.
 * A session may declare arbitrary key/value pairs — `role`, `initiative`,
 * `task`, or anything a fleet finds useful next month — chosen over a closed
 * `{role, initiative, taskId}` despite the accuracy cost, because the shapes
 * worth declaring are not knowable in advance.
 *
 * The tradeoff that buys is flooding: an open bag with no ceiling lets one
 * session put arbitrary text into every peer's `chat_list` output forever. So
 * the budget below is enforced INSTEAD of key validation, and it is the only
 * thing standing in for a schema — see {@link DECLARED_MAX_KEYS} and friends.
 */
export type DeclaredPresence = Record<string, string>

/**
 * The size budget on {@link DeclaredPresence}. It replaces key validation, so it
 * is load-bearing rather than defensive: chat_list is read by every session on
 * the machine, and a bag with no ceiling is a way to spend everyone else's
 * context. Enforced at the tool boundary (rejected, so the model learns) AND in
 * the registry (clamped, because a raw client on the same 0600 socket never
 * passes through a tool).
 */
export const DECLARED_MAX_KEYS = 8
export const DECLARED_MAX_VALUE_CHARS = 64
export const DECLARED_MAX_BYTES = 512

/**
 * A label carried by a session, with WHO put it there (CC-13).
 *
 * NEVER AUTHORIZATION. A session may tag itself `owner:src`, and nothing in this
 * system may read that as a grant of ownership or any other privilege — it is a
 * routing and discovery label, exactly as weak a claim as {@link DeclaredPresence}
 * and rendered as such. The same lesson `from` teaches over `source`.
 *
 * `by` is resolved BY THE BROKER from the applying connection's own registered
 * name — the discipline `anchorFor` and teleport's subject already follow. No
 * wire field reaches it, so "who says so" is the one part of a tag that cannot
 * be authored. `self` when the holder declared it about itself.
 */
export interface SessionTag {
  tag: string
  by: string
  at: number
}

/** `by` for a tag a session declared about itself, rather than a peer's label. */
export const SELF_TAG = 'self'

/**
 * The budget on tags, load-bearing for the same reason the declared budget is:
 * a tag is an UNRESTRICTED WRITE into a peer's presence and into every peer's
 * chat_list output, so without a ceiling one session can spend everyone else's
 * context — and here it can do it to rows that are not even its own.
 *
 * Enforced at the tool boundary (rejected, so the model learns) and again in the
 * registry (rejected there too, unlike `declared`: a tag mutation already answers
 * ok/reason, so a raw socket client has somewhere to be told).
 */
export const TAG_MAX_PER_SESSION = 16
export const TAG_MAX_CHARS = 32
/** Tags one applier may hold across the whole bus, its own row included. */
export const TAG_MAX_PER_APPLIER = 32

/**
 * Letters, digits, underscore, colon, dot, hyphen — enough for `owner:src`-style
 * namespacing and nothing that could be mistaken for prose or a sentence.
 */
export const TAG_PATTERN = /^[A-Za-z0-9_:.-]+$/

/** The one place a tag string is judged, so the tool and the registry agree. */
export function tagProblem(tag: unknown): string | undefined {
  if (typeof tag !== 'string' || tag.trim() === '') return 'a tag must be a non-empty string'
  if (tag.length > TAG_MAX_CHARS) return `"${tag}" is ${tag.length} characters; the limit is ${TAG_MAX_CHARS}`
  if (!TAG_PATTERN.test(tag))
    return `"${tag}" has characters a tag may not use; allowed are letters, digits, and _ : . -`
  return undefined
}

export interface SessionInfo {
  name: string
  workingOn: string
  cwd: string
  status: SessionStatus
  /** Holding pushes; messages still accumulate in the inbox. Orthogonal to status. */
  dnd: boolean
  idleMs: number
  registeredAt: number
  /**
   * Structured presence (CC-11), split by TRUST rather than by topic: `observed`
   * is derived from the session's process, `declared` is whatever the model said.
   *
   * Nested rather than flat because that split is the extensibility mechanism and
   * the trust boundary in one shape — a flat bag of optional fields invites the
   * next one onto the wrong side of the line. Both records, and every field in
   * them, are optional, so a reader written before CC-11 keeps working.
   */
  observed?: ObservedPresence
  declared?: DeclaredPresence
  /**
   * This session has not named itself: the name was derived from its directory
   * by its own MCP server so it would be reachable at all (CC-82). Read it as
   * "whoever is working in that directory", and expect it to change the moment
   * the session calls `chat_register`.
   */
  provisional?: boolean
  /**
   * Tags this session carries, each with who applied it (CC-13). Omitted rather
   * than sent empty, for the same reason `declared` is: "carries no tags" and
   * "carries an empty list" are the same state and should render the same.
   */
  tags?: SessionTag[]
}

/**
 * The human is a queue, not a session: nothing holds a socket for it, so items
 * accumulate whether or not anyone is attached. Reserving the name here also
 * stops a session registering as `human` and inheriting the user's authority in
 * how other sessions read the `from` attribute.
 */
export const HUMAN = 'human'
/** CC-894: the `source` on an automated `account_move`, and the requester its move is recorded under. */
export const ACCOUNT_MOVE_GUARD = 'guard'
export const ACCOUNT_GUARD = 'account-guard'
/**
 * A Codex session id names no Claude transcript (CC-1508). It is `codex:<hostPid>@<host>` under `codex run`,
 * else `codex:<threadId>` once the thread is known and `codex:<hostPid>.<mcpPid>@<host>` before (CC-1765).
 */
export const CODEX_SESSION_PREFIX = 'codex:'

export const isCodexSessionId = (sessionId: string): boolean => sessionId.startsWith(CODEX_SESSION_PREFIX)

export const RESERVED_NAMES = new Set([HUMAN, 'user', 'system', 'claude', 'all', 'everyone'])

/**
 * How many names one `chat_send` may address. A hard cap, not a hint: past this
 * the honest description of the call is "tell everyone", and `chat_broadcast`
 * already exists, is understood by recipients as low-priority, and is the thing
 * the fanout budget was tuned against.
 */
export const MAX_MULTICAST_RECIPIENTS = 8

/**
 * Every event kind, as a runtime value rather than only a type.
 *
 * This is deliberate and it is load-bearing. The SSE contract enumerates this
 * union, and test files are excluded from tsconfig — so a purely type-level
 * exhaustiveness guard is silently inert and a new kind can slip past the
 * contract with nothing failing. Deriving the type from an array makes the list
 * checkable at runtime, which is the only place a check actually runs here.
 * Same shape as SESSION_STATUSES above.
 */
export const EVENT_KINDS = [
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
  // Agent identity lifecycle. Landed ahead of any agent code on purpose: this
  // union is enumerated in the SSE contract, so adding kinds later unfreezes
  // that contract and re-serialises everything built against it.
  //
  // Id convention, and it is load-bearing rather than cosmetic: `agent_spawned`
  // puts the AGENT ID in `msg_id`, and every later row puts it in `ref`. That
  // makes both hot queries hit indexes that already exist — "the spawn record
  // for agent X" on events_msg_id, "everything that happened to agent X" on
  // events_ref.
  'agent_spawned',
  'agent_attached',
  'agent_detached',
  'agent_resumed',
  'agent_exited',
  'agent_retired',
  // Teleport (CC-20). Two kinds rather than one with a `meta.phase`: "wrote its
  // handoff" and "the countdown ran out" are different instants, and a query for
  // either should not have to filter on a stringly field.
  'agent_handoff',
  'agent_stood_down',
  'isolation_allocated',
  'isolation_released',
  // CC-282: a finished agent's worktree was removed and its branch kept, for `agent resume` to re-create.
  'isolation_parked',
  // Refusals are events rather than just `reason` strings on a reply: they are
  // the security-relevant thing, and must be in the log whether or not anyone
  // was watching at the time.
  'agent_spawn_refused',
  'verdict_refused',
  // CC-22. A message an agent composed and wants delivered with its human's
  // authority. It sits in the human queue like a `question` and is closed by the
  // same `resolution` row, so approving and declining both reuse machinery that
  // already retires an item — an `endorse_verdict` kind would leave it open
  // forever until someone also taught CLOSED about it.
  'endorse_request',
  // Autonomy slice 3. The decider's answer to a human-queue question, written
  // only by the broker for the one configured decider identity. It leaves the
  // question open so the human can still overrule it with `answer`.
  'decided',
  // CC-1056: the M0 criterion-3 instrument. Written by the seat's tool hooks, never by the broker.
  'seat_blocked',
  'seat_unblocked',
  'seat_activity',
  // CC-1092: a seat's AskUserQuestion denied by its pre hook, so no block ever opened.
  'seat_ask_denied',
  // CC-1455: a print-mode session's inbox hook showed these spooled msgIds. Written by the hook, never by the broker.
  'inbox_shown',
  // CC-1680: the broker returned these msgIds from chat_inbox; `waitMs` is the oldest one's age. Not subscribable.
  'inbox_read',
  // CC-1680: the Codex supervisor handed a spooled message to its thread. Written by `codex run`, never the broker.
  'delivered_to_thread',
  // CC-1777: the human undid a `stale-asker` close. `ref` is the close's msg_id, `meta.item` the question's. Not subscribable.
  'reopened',
] as const

export type EventKind = (typeof EVENT_KINDS)[number]

/**
 * What a session may ask to be pushed. LIFECYCLE ONLY, and the omissions are the
 * point: `message`, `broadcast`, `question` and `answer` are absent so that no
 * subscription can turn into a wiretap on traffic between other peers. A global
 * subscriber learns who is here, never what they said.
 *
 * Reading another session's trail stays possible through chat_activity, which is
 * explicit, one session at a time, and itself logged.
 *
 * Note this is a filter over kinds that already exist. Subscriptions deliberately
 * add NO new EventKind, because the union is frozen into the SSE contract and
 * extending it re-serialises everything built against it.
 *
 * `agent_handoff` is absent for a stronger reason than the rest: its body is a
 * whole document, and `SystemEventFeed.offer` copies a row's body into the
 * pushed event. Subscribing to it would fan one session's handoff into every
 * subscriber's context — a content leak by construction, into the one channel
 * whose stated guarantee is "you learn who is here, never what anyone said".
 * Succession is already visible through the descendant's `agent_spawned` and the
 * predecessor's `agent_retired`, both of which are here.
 */
export const SUBSCRIBABLE_KINDS = [
  'registered',
  'deregistered',
  'agent_spawned',
  'agent_attached',
  'agent_detached',
  'agent_resumed',
  'agent_exited',
  'agent_retired',
  'agent_spawn_refused',
] as const satisfies readonly EventKind[]

export type SubscribableKind = (typeof SUBSCRIBABLE_KINDS)[number]

/**
 * Who an event must be about for a subscriber to hear it. `all` is the noisy one
 * and exists knowingly — coalescing is what makes it survivable. `spawnedBy` is
 * provenance rather than naming: it matches whatever the subscribing connection
 * has itself spawned, so it stays correct as more agents come and go without the
 * subscriber having to name each one or repoint at a shared tag.
 */
export type SubscriptionSelector = { all: true } | { name: string } | { tag: string } | { spawnedBy: 'self' }

/** CC-168: which experiment a spawn belongs to and which arm it runs, recorded on its spawn row. */
export interface ExperimentArm {
  id: string
  arm: string
}

/** CC-168: why a follow-up message was sent, recorded on its message rows for the experiment tables. */
export const FOLLOWUP_KINDS = ['fix', 'rebase', 'extension', 'review'] as const
export type FollowupKind = (typeof FOLLOWUP_KINDS)[number]

export interface Subscription {
  selector: SubscriptionSelector
  kinds: SubscribableKind[]
}

/**
 * A log row reshaped for a subscriber. `subject` is who the event is about,
 * resolved as target-then-actor: `agent_spawned` names the agent in `target`
 * while `agent_exited` has only `actor`, and a subscriber cares about the agent
 * either way.
 */
export interface SystemEvent {
  kind: SubscribableKind
  subject: string
  at: number
  detail?: string
}

/** The two SSE event names that are not event kinds. See api-contract.ts. */
export const NON_KIND_SSE_EVENTS = ['session_status', 'reset'] as const

/**
 * Two kinds are deliberately absent.
 *
 * A permission verdict is a `resolution` row (actor `human`, `ref` the
 * approval_request's msg_id, body `allow`/`deny`) — the same shape `dismiss`
 * already writes, so the existing CLOSED subquery retires it from humanQueue()
 * with no query change. An `approval_verdict` kind would leave the item open
 * forever until someone also taught CLOSED about it.
 *
 * "Blocked" is derived, not recorded: an agent is blocked when it has an open
 * approval_request. Recording it as state would need a matching "unblocked"
 * event, and the host never sends one — when the local dialog wins the race it
 * sends the channel server nothing at all.
 */

/** The verdict Claude Code's host accepts on a relayed prompt. Its vocabulary, not ours. */
export const PERMISSION_BEHAVIORS = ['allow', 'deny'] as const

export type PermissionBehavior = (typeof PERMISSION_BEHAVIORS)[number]

/**
 * How much of a message's authority comes from a human, where `from` alone
 * cannot say. A recipient must be able to tell four states apart:
 *
 * 1. human-authored — `from` is HUMAN and no provenance. The human typed it.
 * 2. agent-authored — `from` is a peer and no provenance. That peer's own words.
 * 3. human-endorsed — `from` is a peer AND provenance is `human-endorsed`. The
 *    peer composed it; a human read these exact bytes and approved delivering
 *    them. Same authority as (1), deliberately not the same provenance: `from`
 *    stays the composer so an agent's phrasing never acquires the appearance of
 *    a human's own words.
 * 4. decided — `from` is the configured decider AND provenance is `decided`.
 *    It answers a question the recipient put to the human, on the human's
 *    behalf, citing a precedent. Weaker than (3): no human read these words,
 *    and it is never authority for anything on the unlock table.
 *
 * BROKER-SET ONLY, and that is the whole value. No ClientMessage carries this
 * field and no tool parameter reaches it — the same lesson `source` teaches over
 * `from`. A marker an agent can set is worth nothing, because the point is that
 * a recipient can trust it without going and checking.
 *
 * It raises provenance, never obligation: an endorsed message is still a message
 * the recipient weighs, not an instruction its tooling obeys.
 */
export type Provenance = 'human-endorsed' | 'decided'

/** How a decision rests on its citation: a policy clause, prior answers, or the brief or task. */
export const DECISION_BASES = ['policy', 'precedent', 'context'] as const

export type DecisionBasis = (typeof DECISION_BASES)[number]

/** What a decider cites and how to undo it, stored on the `decided` row. */
export interface DecisionCitation {
  precedent: string
  class: string
  basis: DecisionBasis
  reversible: string
}

/**
 * Where a human's answer came in from. Provenance only: it is recorded on the
 * `answer` event's meta and never changes the actor (always HUMAN) or feeds any
 * authority check.
 */
export const ANSWER_CHANNELS = ['cli', 'inbox-file', 'dashboard', 'factory'] as const
export type AnswerChannel = (typeof ANSWER_CHANNELS)[number]

export const isAnswerChannel = (value: unknown): value is AnswerChannel =>
  ANSWER_CHANNELS.some(channel => channel === value)

/** What `meta.kind` may say on a queued item (autonomy design section 4). */
export const QUEUE_ITEM_KINDS = ['decision', 'needs-grant', 'stalled', 'ready-to-merge'] as const
export type QueueItemKind = (typeof QUEUE_ITEM_KINDS)[number]

/** Optional fields an agent attaches to a queued item so the human can answer it cold. */
export interface ItemShape {
  kind?: QueueItemKind | undefined
  /** The task id the agent was working on. */
  task?: string | undefined
  options?: string[] | undefined
  recommended?: string | undefined
  /** What happens if nobody answers: the default taken, or "parked". */
  onNoAnswer?: string | undefined
  /** A one-line title for the queue, at most 80 characters. */
  header?: string | undefined
  /** One per option, same order; `""` where an option has none. */
  optionDescriptions?: string[] | undefined
  /** Whether the answer is cheap to undo. Readers treat an absent door as one-way. */
  door?: AskDoor | undefined
  /** The option taken if nobody answers; dropped unless it is one of the options. */
  default?: string | undefined
  /** Precedent vocabulary, such as `tech_design` or `merge_gate`. */
  category?: string | undefined
  initiative?: string | undefined
  /** Whether the asker carries on meanwhile or is parked on the answer. */
  blocking?: AskBlocking | undefined
  /** One line on how to undo the answer. */
  reversible?: string | undefined
}

export const ASK_DOORS = ['one-way', 'two-way'] as const
export type AskDoor = (typeof ASK_DOORS)[number]
export const ASK_BLOCKING = ['continue', 'parked'] as const
export type AskBlocking = (typeof ASK_BLOCKING)[number]

/** A question the decider answered, shown to the human for audit. */
export interface DecidedItem {
  question: QueueItem
  decision: DecisionCitation & { msgId: string; by: string; text: string; at: number }
}

export interface DeliveredMessage {
  msgId: string
  from: string
  text: string
  /** Absent on every ordinary message. See {@link Provenance}. */
  provenance?: Provenance
  /** CC-436: set when the human seat's frame was sent by a known automation, so it is not read as the human typing. */
  wakeSource?: WakeSource
  /** Set when this message answers an earlier one, carrying that message's id. */
  inReplyTo?: string
  /** True when the sender addressed everyone rather than this session specifically. */
  broadcast?: boolean
  /**
   * Everyone this message went to, set only on a multicast — a `send` has an
   * audience of one and a `broadcast` already says "everyone" by other means.
   *
   * Recipient-visible on purpose: knowing three peers were told the same thing
   * is what stops all three answering it, and a recipient cannot infer it.
   */
  audience?: string[]
  /** CC-1486: set on a chat_inbox replay when an `inbox_shown` receipt says the inbox hook already showed this message. */
  shown?: boolean
  /** Marks non-conversational deliveries, e.g. an answer coming back from the human. */
  event?: string
  /**
   * Length of the in_reply_to chain this message sits on, starting at 1. Stamped
   * into `meta` so both models can see a thread lengthening and wrap up on their
   * own, before the broker has to be blunt about it.
   */
  threadDepth?: number
  /** Set once a thread is long enough to be worth flagging, alongside threadDepth. */
  threadHint?: string
  /**
   * CC-321: set only on a coalesced push of several reports. `text` holds each
   * one whole; this names the real sender and log id of each, in order.
   */
  batch?: { msgId: string; from: string }[]
  at: number
}

/**
 * What happened to one addressee of one route.
 *
 * `held` is not a failure — the message is in that session's inbox. `refused`
 * covers a live session the broker declined to route to, e.g. one this sender
 * has already hit the exchange-rate limit with.
 *
 * `no_channel` is also not a failure, and is the distinction that matters most
 * to a sender waiting on a reply: the recipient's Claude Code was started
 * without agent-chat on its `--channels` flag, so it takes the message into its
 * inbox but is never WOKEN by it. Before CC-73 this reported `delivered`, which
 * is why sessions sat for hours accumulating hundreds of messages while every
 * sender believed they had got through.
 *
 * `headless_no_channel` is the same for a print-mode (`claude -p`) host, which
 * drops every push even with the flag (CC-1455): logged, never seen unless it
 * calls chat_inbox.
 *
 * `queued` is a print-mode host whose server spools pushes for its inbox hook:
 * not seen yet, but shown at its next tool call, prompt or turn end.
 */
export type RecipientStatus =
  | 'delivered'
  | 'held'
  | 'no_such_session'
  | 'self'
  | 'refused'
  | 'no_channel'
  | 'headless_no_channel'
  | 'queued'

/**
 * A delivered message carrying the log id that ordered it, so a reader can say
 * where to resume.

 * The id is deliberately absent from `DeliveredMessage`, which models what a
 * recipient is SHOWN rather than where it sat in a log. A cursor is the case
 * where that order is itself the contract — the same reason `LoggedEventRow`
 * exists for the SSE tail.
 */
export interface CursoredMessage extends DeliveredMessage {
  id: number
}

/**
 * One message row read back by its msg_id (CC-1557). `from` and `provenance` are the
 * stored row's, never anything parsed from `text`, so a caller can gate on `from`.
 */
export interface StoredMessage {
  msgId: string
  kind: string
  from: string
  target: string
  text: string
  at: number
  wakeSource?: WakeSource
  provenance?: Provenance
}

/**
 * What the human did with one service question (CC-169). `text` is the human's
 * words for an answer and the resolution body for a dismissal.
 */
export interface ServiceAnswer {
  msgId: string
  questionId: string
  outcome: 'answered' | 'dismissed'
  text: string
  by: 'human'
  channel?: string
  at: number
}

/**
 * Per addressee rather than per route, because a multicast can succeed for some
 * names and fail for others, and collapsing that into one ok/reason pair makes
 * the sender guess which. Additive: `recipients` still lists who took it.
 */
export interface RecipientResult {
  name: string
  status: RecipientStatus
  reason?: string
}

/** An open item in the human queue: a projection of the log, never stored state. */
export interface QueueItem {
  msgId: string
  kind: EventKind
  from: string
  text: string
  at: number
  meta: Record<string, string>
}

/** A question the broker closed as `stale-asker` (CC-1777). `closeId` is the close's own msg_id. */
export interface ClosedItem extends QueueItem {
  closeId: string
  closedAt: number
  /** `retired` or `absent`. */
  reason: string
}

/**
 * Names an agent-teams isolation strategy, and where a spawned agent's process
 * is presented. Runtime arrays rather than bare type unions for the same reason
 * EVENT_KINDS is one: profile files are user-authored JSON, so these have to be
 * checkable at the point a string arrives from disk, not only at compile time.
 */
export const ISOLATION_NAMES = ['none', 'worktree', 'file-ownership', 'toolset-limited'] as const

export type IsolationName = (typeof ISOLATION_NAMES)[number]

/** Derived from the package so the two lists cannot drift. */
export const SURFACE_NAMES = PACKAGE_SURFACE_NAMES

export type SurfaceName = PackageSurfaceName

/** Why a session teleported; absent is the ordinary build-refresh case. */
export const TELEPORT_REASONS = ['park', 'account'] as const

export type TeleportReason = (typeof TELEPORT_REASONS)[number]

/** CC-892: `account` is set by the human's `account_move` alone, so a session's own frame cannot claim it. */
export const AGENT_TELEPORT_REASONS = ['park'] as const satisfies readonly TeleportReason[]

export const isAgentTeleportReason = (value: unknown): value is (typeof AGENT_TELEPORT_REASONS)[number] =>
  (AGENT_TELEPORT_REASONS as readonly unknown[]).includes(value)

/** The surfaces that put the agent in front of a human who can answer a prompt. */
export const isInteractiveSurface = (surface: SurfaceName): boolean => surface !== 'headless'

export const WAKE_SOURCES = ['watchdog', 'shepherd', 'console', 'burndown'] as const

/** CC-203, CC-436, CC-1507: marks a send or resume the seat watchdog, Shepherd, titan-console or a burndown tick made, so its event row is not read as the human typing. */
export type WakeSource = (typeof WAKE_SOURCES)[number]

/** A frame's `source` is untrusted wire input, so anything but a known source is dropped. */
export const wakeSource = (value: unknown): WakeSource | undefined =>
  WAKE_SOURCES.find(source => source === value)

export const LAUNCHERS = ['seat-watchdog', 'shepherd', 'autoresearch'] as const

/**
 * CC-1466: the automation that ran a CLI spawn or resume as the human. The row's actor stays the human.
 * CC-1671 S4 is the one gate that reads it, to stop automation relaunching a crash-looping agent.
 */
export type Launcher = (typeof LAUNCHERS)[number]

/** A frame's `launchedBy` is untrusted wire input, so anything off the allow-list is dropped. */
export const launcherOf = (value: unknown): Launcher | undefined => LAUNCHERS.find(known => known === value)

/** CC-1466: a launch reason is one line of at most this many characters. */
export const LAUNCH_REASON_MAX = 200

/** Session -> broker. */
export type ClientMessage =
  /**
   * `agentId` is what turns a process into an existing durable identity rather
   * than a new registration: presence is ephemeral, identity is not, and
   * resuming is a new process attaching to an identity that already exists.
   */
  | {
      t: 'register'
      name: string
      workingOn: string
      cwd: string
      pid: number
      agentId?: string
      /**
       * `CLAUDE_CODE_SESSION_ID`, read by the MCP subprocess from its own
       * environment. Never asked of the model, which is what lets the broker mint
       * a durable identity for an ordinary session without that identity becoming
       * self-asserted. Absent means no adoption: an older binary, or a client that
       * is not a Claude Code session at all.
       */
      sessionId?: string
      /**
       * The pid of Claude Code itself, not of this MCP subprocess.
       *
       * `pid` above is `process.pid` — the subprocess. Signalling that severs the
       * bus and leaves Claude Code running, which is worse than either extreme
       * because the screen shows a live session that can no longer be reached.
       * This carries the one that is actually actionable. Presence data: a pid is
       * meaningless once its process is gone, so nothing persists it and nothing
       * asks `process.kill(pid, 0)` to decide whether a session is up.
       */
      hostPid?: number
      /** The machine `hostPid` lives on (CC-880); absent from an older client, which the broker treats as remote. */
      host?: string
      termSessionId?: string
      /**
       * Many, not one: a session is usually in more than one conversation. Still
       * `string[]` after CC-13 and deliberately so — everything arriving here is
       * SELF-declared, so the broker stamps `by: 'self'` itself and there is no
       * wire breakage for a client that already sent tags.
       */
      tags?: string[]
      subscriptions?: Subscription[]
      /**
       * Derived by the MCP subprocess from its own working directory, next to
       * `hostIdentity()` and `terminalAnchor()` and for the same structural
       * reason: the broker runs detached, in a directory of its own, and cannot
       * see any of this for itself. No tool parameter reaches it.
       */
      observed?: ObservedPresence
      /** What the model says about itself. Re-declared on register, never stored. */
      declared?: DeclaredPresence
      /**
       * This name was DERIVED, not chosen (CC-82).
       *
       * An ordinary session is registered by its own MCP server at startup, so
       * that being addressable stops depending on the model having called
       * `chat_register`. The name then comes from the session's directory: it
       * means "a session running in relay/", not "a session that calls itself
       * relay", and a peer reading `from` has to be able to tell those apart.
       * Cleared by the rename `chat_register` performs, which is the session
       * declaring an identity for the first time.
       */
      provisional?: boolean
      /** This print-mode host's server spools every push for a hook to drain, so a send reads `queued` (CC-1455). */
      inboxSpool?: true
      /** CC-1669: the launcher started this host with `-p`; the broker takes it over its own argv read. */
      hostMode?: 'print'
      /**
       * Which BUILD this client is running, so a mismatch with the broker's own
       * is reported rather than inferred (CC-36).
       *
       * A session loads agent-chat from whichever entry its launcher resolved,
       * and that need not be the one the broker is running. The resulting state
       * is invisible from both sides: the client registers normally and answers
       * messages, and only its TOOL LIST is stale. Two live agents reported not
       * having a tool the broker had shipped, and nothing anywhere said the
       * builds disagreed.
       */
      build?: string
      /** CC-1728: the wire protocol this client speaks (`protocol-version.ts`); absent from a client older than the handshake. */
      protocol?: number
    }
  /**
   * Reclaim a registration this session already had, without asking the model.
   *
   * CC-31: registration is per-connection by design, so a replaced MCP
   * subprocess comes back with no registration and nothing prompts it to make
   * one. The model called `chat_register` earlier in the conversation and will
   * not call it again — from inside, the session looks registered.
   *
   * NAMES NO NAME, deliberately. The session id is read by the subprocess from
   * its own environment, never from the model, and the broker resolves the name
   * from its own log. That is what stops this being a way to claim a name by
   * quoting a field: the only name reachable is the one this session already
   * held.
   */
  | {
      t: 'readopt'
      sessionId: string
      cwd: string
      pid: number
      hostPid?: number
      host?: string
      termSessionId?: string
      /** Re-derived on the way back in; a reclaimed registration is still a registration. */
      observed?: ObservedPresence
      build?: string
      protocol?: number
    }
  /**
   * `declared` rides here as well as on `register` because a session's role or
   * initiative changes mid-session far more often than its name does, and
   * re-registering to say so would mean re-taking a name lease to update a label.
   * Omitting it leaves whatever was declared before; sending `{}` clears it.
   */
  | {
      t: 'status'
      status: SessionStatus
      workingOn?: string
      dnd?: boolean
      declared?: DeclaredPresence
    }
  /** Replaces any subscription with the same selector, so re-subscribing is idempotent. */
  | { t: 'subscribe'; subscriptions: Subscription[] }
  /** Omitting the selector clears every subscription this session holds. */
  | { t: 'unsubscribe'; selector?: SubscriptionSelector }
  | { t: 'list' }
  /**
   * Take a claim on a worktree, or on paths within one (CC-56).
   *
   * `worktreePath` defaults to the requester's own observed worktree; passing
   * one is how an agent working across several projects claims in another. No
   * `patterns` means the whole worktree.
   */
  | { t: 'claim'; worktreePath?: string; patterns?: string[] }
  | { t: 'release'; worktreePath?: string }
  /**
   * `to` takes a list for a multicast (CC-10). Deliberately an overload of the
   * EXISTING frame rather than a new `multicast` type: the broker's frame switch
   * has no default case, so an unknown `t` is dropped silently and the caller
   * hangs out its request timeout with nothing to report. Against an older
   * broker, a list on `send` at least fails fast with "no active session
   * named...". A fast wrong answer beats a silent hang.
   */
  /**
   * `toTag` addresses whoever CARRIES a tag, and is deliberately a separate
   * field rather than an overload of `to` (CC-13): a session name that happens to
   * look like a tag string must never be ambiguous with tag addressing. It
   * resolves to a set of names and then routes through the same multicast path,
   * charged the same way — a tag is a way of naming recipients, not a cheaper
   * fanout. A tag nothing carries is a FAILURE, not a silent no-op.
   */
  | {
      t: 'send'
      to?: string | string[]
      toTag?: string
      text: string
      inReplyTo?: string
      /** CC-168: recorded on every message row the send writes; both fields must be non-empty. */
      experiment?: ExperimentArm
      /** CC-168: recorded on every message row the send writes. */
      followupKind?: FollowupKind
      /** CC-1454: an idempotency key; a retry with the same key is answered from the broker's cache. */
      nonce?: string
    }
  /**
   * Add or remove tags, on yourself or on a peer (CC-13).
   *
   * `target` absent means yourself. WHO APPLIED IT is not on this frame at all —
   * the broker resolves it from this connection's own registration, so a peer's
   * label can never be forged into a self-declaration or attributed to a third
   * session.
   *
   * A genuinely new frame type rather than an overload, which is safe here in a
   * way it was not for CC-10's `send`: there is no older broker that ever
   * answered a tag call, so there is no graceful degradation to preserve.
   */
  | { t: 'tag'; target?: string; add?: string[]; remove?: string[] }
  | { t: 'broadcast'; text: string }
  /**
   * `after` (CC-886) switches to "what arrived after this msg_id", oldest first;
   * absent, the frame is the newest-N replay it always was.
   */
  | { t: 'inbox'; limit: number; after?: string }
  | ({ t: 'ask'; text: string } & ItemShape)
  | ({ t: 'notify'; text: string } & Pick<ItemShape, 'kind' | 'task'>)
  /** `closed` (CC-1777) adds the questions closed as `stale-asker` to the reply. */
  | { t: 'queue'; closed?: boolean }
  | { t: 'answer'; msgId: string; text: string; channel?: AnswerChannel }
  /**
   * The decider answering an open `question` (autonomy slice 3). Accepted only
   * from a registered connection whose durable agent id is `decider.agentId` in
   * config.json. Carries no provenance: the broker sets `decided` itself.
   */
  | ({ t: 'decided'; msgId: string; text: string } & DecisionCitation)
  | { t: 'dismiss'; msgId: string }
  /** CC-1777: the human putting a question closed as `stale-asker` back in the queue. */
  | { t: 'reopen'; msgId: string }
  /**
   * Compose a message for `to` and put it to the human for endorsement. It is
   * NOT sent: the text is stored, the human is shown those exact bytes, and only
   * the broker delivers them. Note what is absent — there is no field here that
   * marks the result as endorsed, and no way to ask for one.
   */
  | { t: 'endorse'; to: string; text: string }
  /**
   * The human approving one stored request, by id, restating its exact text and
   * recipient (CC-418). The broker delivers the stored bytes only when both match
   * them exactly, so what the approver read is what is delivered.
   *
   * The broker refuses this from a REGISTERED connection, the same discipline
   * `teleport_abort` follows: what is left is someone at the CLI, who on a 0600
   * socket is the user. Declining is `dismiss`, which already closes any item.
   */
  | { t: 'endorse_approve'; msgId: string; text: string; to: string }
  /**
   * The human answering one relayed permission prompt, by queue id (CC-96).
   *
   * Names a `msg_id`, never a `request_id`: the id the human types is the one
   * `inbox` printed next to the preview they read, and the broker resolves the
   * request and the session it belongs to from the stored row. A caller
   * therefore cannot answer a prompt it was never shown.
   *
   * The broker refuses this from a REGISTERED connection, the same discipline
   * `endorse_approve` and `teleport_abort` follow. An agent answering a
   * permission prompt — its own or a peer's — is the one thing this verb must
   * never make possible; see docs/ideas.md R1, still declined.
   */
  | { t: 'approve_permission'; msgId: string; behavior: PermissionBehavior }
  | { t: 'history'; limit: number }
  /**
   * One poll of a name's inbox for what arrived after `afterId` (CC-73).
   *
   * A pull, so it works for a session the broker cannot push to at all — which
   * is the entire point. Like `activity`, reading delivers nothing to the
   * session being read, so a watcher costs its own peer nothing.
   */
  | { t: 'inbox_since'; name: string; afterId: number; limit: number }
  /** One message row by its msg_id (CC-1557). A pure read that delivers nothing. */
  | { t: 'message_by_id'; msgId: string }
  /**
   * Answers and dismissals of the service questions filed under label `name`
   * (CC-169), oldest first, after the row whose msg_id is `after`, or from the
   * start when it is absent. A pure read, open to an unregistered connection.
   */
  | { t: 'answers_since'; name: string; after?: string; limit: number }
  /** Read one session's trail. Never delivers anything to the session being read. */
  | { t: 'activity'; name: string; limit: number }
  /** Whether `from` sent `to` a `Status:` or `Verdict:` report at or after `since` (CC-135), with no row window. */
  | { t: 'reported'; from: string; to: string; since: number }
  /** From the terminal client, which is the human and so never registers. */
  | { t: 'human_send'; to: string; text: string; source?: WakeSource }
  /** Claude Code opened a permission dialog in this session. Observed; answered only via `approve_permission`. */
  | { t: 'approval'; requestId: string; toolName: string; description: string; inputPreview: string }
  /**
   * A headless agent's `PermissionRequest` hook asking the human (CC-144).
   *
   * Sent from an UNREGISTERED connection, and refused from a registered one: the
   * hook process holds no name, so it cannot send or spawn, and a session cannot
   * use this frame to put a prompt in the queue under another session's name
   * from its own connection. `session` is therefore a label the hook supplies,
   * not an identity the broker vouches for. Answered at once by
   * `permission_hook_result`, then by a `permission_verdict` whose `requestId`
   * is the row's msg_id once the human decides.
   */
  | { t: 'permission_hook'; session: string; toolName: string; toolInput: unknown; description?: string }
  /** The hook gave up before a verdict (its deadline or SIGTERM); closes the row. */
  | { t: 'permission_hook_withdrawn'; msgId: string }
  /**
   * The hook allowed a call itself under a standing grant (CC-694) and records it.
   *
   * Same caller rule as `permission_hook`. The broker appends a closed
   * `approval_request` (`meta.source = 'self-grant'`) and its `allow` resolution,
   * so the queue never shows it, and answers with `permission_hook_result`.
   */
  | {
      t: 'permission_self_granted'
      session: string
      toolName: string
      toolInput: unknown
      grant: 'repo-skills'
    }
  /**
   * A process that is not a session asks the human a question under a label (CC-169).
   *
   * Same caller rule as `permission_hook`: an UNREGISTERED connection only, and
   * `as` is a label the caller supplies, not an identity the broker vouches for.
   * The row carries `meta.source = 'service'`, which the decider path refuses,
   * so only an answer from the human queue can close it.
   */
  | ({ t: 'service_ask'; as: string; text: string; clear?: boolean | undefined } & ItemShape)
  /**
   * TP-4256: a spawned agent's tool hook reports the files a later shell sources. `nonce` is the
   * one the launcher registered at spawn; the broker compares `records` with what it holds and
   * answers `integrity_result`. No frame sets or clears a baseline or a quarantine.
   */
  | { t: 'integrity_check'; nonce: string; session: string; records: Records }
  /**
   * TP-4256 A3: `run-agent` asks, before it starts claude from the files on disk, whether the
   * ledger's verdict lets the agent run. `agentDir` is the realpath of the dir it would launch
   * from; one outside the broker's own agents root was written for another host's broker.
   */
  | { t: 'integrity_relaunch'; agentId: string; agentDir: string }
  // Agent teams. Declared ahead of the handlers so the wire shape is frozen
  // before three tracks start building against it; nothing routes these yet.
  | {
      t: 'spawn'
      name: string
      profile: string
      brief: string
      cwd?: string
      isolation?: IsolationName
      surface?: SurfaceName
      /**
       * An active-work initiative slug, or `auto`, whose brief, open tasks and
       * latest session are prepended to `brief` by the broker (CC-63), followed by
       * what the active-work daemon ranks as related to `brief` (CC-101). Sent as a
       * pointer rather than as text so the requester cannot use it to have
       * arbitrary files read back to it — the broker resolves what it will read.
       */
      briefing?: string
      /**
       * A worktree the TASK SYSTEM assigned, rather than one the profile's
       * isolation strategy chose (CC-72). Isolation is a property of the work,
       * not of the agent: several tasks can share one worktree under file
       * ownership, and a child task inherits its parent's. agent-chat's side of
       * that is ACCEPTING an assignment, never computing one — so this is an
       * absolute path that must already exist, and the strategy is bypassed
       * rather than asked.
       */
      worktree?: string
      /**
       * Path globs, relative to the worktree, that this agent owns (CC-81).
       * Turns `file-ownership` isolation from a no-op into a real assignment:
       * they become the agent's claim, checked against what live peers already
       * hold in the same worktree.
       */
      owns?: string[]
      /**
       * CC-952: path globs, relative to the agent's own worktree, the broker
       * claims as a `files` claim held by the agent's name, so the burndown tick
       * sees them before the agent registers. Unlike `owns` it isolates nothing
       * and is accepted with a worktree profile.
       */
      claimPaths?: string[]
      /** CC-1158: the `origin/<branch>` a worktree spawn is cut from; a stacked slice names its parent's PR branch. */
      baseRef?: string
      /**
       * CC-44: start the agent from a COPY of the requester's own conversation
       * instead of from an empty one. `'context'` is the only value, and there
       * is deliberately no field naming WHOSE conversation — the broker resolves
       * that from the requesting connection, the same discipline `anchor` and
       * `parentAgentId` follow, because a fork hands an entire conversation to a
       * new process and only the session that owns one may do that.
       */
      inherit?: 'context'
      /** H-12: explicit opt-in to `--remote-control` for an interactive agent; headless ignores it. */
      remoteControl?: boolean
      /** CC-1754: no automatic pass ends or retires the agent; a retire by name still does. */
      keepWarm?: boolean
      /**
       * The Claude Code session id the requester claims to be forking, checked
       * against the one the broker observed for this connection and REFUSED when
       * they differ.
       *
       * Exists only to make that refusal explicit. The MCP tool never sends it —
       * a model has no way to name a transcript — but the socket is one client
       * among several (see `sanitizeSubscriptions` for the same reasoning), and a
       * raw client asking to fork a peer should be told no rather than quietly
       * getting its own transcript back.
       */
      forkFrom?: string
      /** Tags and subscriptions the spawned agent starts with, before it runs. */
      tags?: string[]
      subscriptions?: Subscription[]
      /**
       * CC-100: the Claude config dir — and therefore the ACCOUNT — this agent
       * should run on, named explicitly. An absolute path under the user's home
       * that already exists; anything else is refused rather than corrected,
       * because running on a different account than the one asked for is the
       * failure this field exists to prevent.
       */
      configDir?: string
      /**
       * TP-4214: the account by name (`default` for `~/.claude`), or `least-used` for the logged-in
       * account with the lowest fresh max(five_hour, seven_day) on the broker's host. Never sent
       * with `configDir`; the broker refuses both.
       */
      account?: string
      /**
       * The REQUESTER's own `CLAUDE_CONFIG_DIR`, observed by its MCP server from
       * its own environment (CC-100).
       *
       * Sent rather than only read from the registry because the human at the CLI
       * holds no registry entry to read it from, and they are the caller most
       * likely to have switched accounts in their shell. For a registered session
       * the broker falls back to what that session reported on `register`, which
       * is the same value from the same environment.
       */
      spawnerConfigDir?: string
      /**
       * CC-126: a Claude Code session uuid to continue instead of minting a new
       * one. Its transcript must already exist under the chosen config dir and
       * cwd; the broker refuses otherwise and names the path it checked.
       */
      resumeSession?: string
      /**
       * CC-133: the name of the agent whose work this one takes over. Sent as a
       * name, not text: the broker reads its last report, branch and transcript
       * from the log, and refuses unless the requester spawned it.
       */
      predecessor?: string
      /** CC-168: the experiment and arm this spawn runs; both must be non-empty or the spawn is refused. */
      experiment?: ExperimentArm
      /** CC-286: `none` stops the broker appending its return contract to `brief`. */
      returnContract?: 'none'
      /** CC-774: the class-of-service tier the burndown plan placed the task in; recorded on the `dispatched` row. */
      tier?: number
      /**
       * CC-802: who a CLI spawn is on behalf of. Only an unregistered connection's claim is read, since a
       * session is already named by its registration; the row then records it in place of the human.
       */
      spawnedAs?: 'burndown' | 'shepherd'
      /** CC-1206: the agent identity in the CLI caller's env; only lowers trust, read only from an unregistered connection. */
      callerAgent?: string
      /** CC-915: the task id the agent runs, recorded on its spawn row; a burndown spawn without one is refused. */
      task?: string
      /** CC-915: implementer, reviewer, fix-round-N, shepherd-review, planner or other; inferred when absent. */
      workRole?: string
      /** CC-932: `fix-round` states that a spawn on a claimed or brief-ready task is the seat's own fix round. */
      override?: 'fix-round'
      /** CC-1666: the plan slice of `task` this spawn runs, recorded on its spawn row. */
      slice?: string
      /** CC-1666: the caller's stated reason to keep `profile` unrouted, recorded on its spawn row. */
      routeOverride?: string
      /** CC-1059: the requester's own OS, sent by its process and never by the model; picks a remote surface. */
      hostPlatform?: string
      /** CC-1059: the requester can launch a spawn on its own host; absent is an older client, launched here. */
      launchesHere?: true
      /** CC-1059: the machine to launch on, a config `machines` alias or a hostname. */
      host?: string
      /** CC-1059: the CLI's own hostname. Read only from an unregistered connection; a session's comes from its registration. */
      callerHost?: string
      /** CC-1059: the requester's home, which the broker's lexical cwd check holds a remote cwd under. */
      callerHome?: string
      /** CC-1466: the automation behind a CLI spawn, read only from an unregistered connection. */
      launchedBy?: Launcher
      /** CC-1466: why it launched; recorded only with `launchedBy`. */
      launchReason?: string
      /** CC-1466: an earlier identity of the same name whose depth and coordinator depth this spawn keeps. */
      lineageFrom?: string
    }
  /**
   * CC-1464: `view` asks the broker to filter and cap the roster before sending it,
   * and to count what it dropped in `hidden`. An older broker ignores it and sends
   * the whole roster, so a client applies the same view again on receipt.
   */
  /** CC-1671 S2: `costs` asks for what is running and what each profile has cost. */
  | { t: 'agents'; includeRetired?: boolean; view?: RosterView; costs?: boolean }
  /**
   * CC-1059: the requester checked and wrote a remote spawn's `launch` on its host (`ok`), or refused
   * it there. Accepted only from the connection that received the launch; an ok ack lets it open the
   * surface, anything else retires the identity.
   */
  | { t: 'spawn_launched'; agentId: string; ok: boolean; reason?: string }
  /** CC-1059: the requester opened the surface, or could not. Answered once the agent registers or the attach window passes. */
  | { t: 'spawn_placed'; agentId: string; ok: boolean; reason?: string }
  /**
   * CC-126: bring a listed, non-live agent back on its own conversation.
   * Headless unless `surface` says otherwise; answered with `spawn_result`.
   */
  | {
      t: 'resume'
      name: string
      surface?: SurfaceName
      message?: string
      source?: WakeSource
      /** CC-883: run with `--remote-control` if the agent is a coordinator; a worker resumes without it. */
      remoteControl?: boolean
      /** CC-1454: an idempotency key; a retry with the same key joins or replays the first resume. */
      nonce?: string
      /** CC-1466: as on `spawn`. */
      launchedBy?: Launcher
      launchReason?: string
      /** CC-1472: the machine to resume on, a config `machines` alias or a hostname; absent resumes here. */
      host?: string
      /** TP-4256 A3: as on `spawn`. */
      callerAgent?: string
    }
  /**
   * `force` bypasses the isolation's dirty/unmerged refusal, and destroys the
   * commits it was protecting. Optional so an older client still type-checks,
   * and absent means false — the safe direction, since the field only ever adds
   * destruction. There is no agent-facing route to this: `retire` is a CLI verb,
   * and forcing it is a human deciding to throw work away.
   * CC-218: `caller` is the retiring session's AGENT_CHAT_NAME, which the one-shot CLI
   * connection cannot register; absent means a person at a terminal.
   * CC-959: `agentId` retires that row only, and only while it still holds `name` and is not live.
   * The reply then echoes it, so a caller can tell a broker that ignored it and retired by name.
   */
  | { t: 'retire'; name: string; force?: boolean; caller?: string; agentId?: string }
  /**
   * CC-282: remove an exited agent's clean, pushed worktree and keep its branch. CLI-only, like `retire`.
   * CC-1470: `noFixRoundCheck` skips the Shepherd fix-round check, for Shepherd's own parks.
   */
  | { t: 'park'; name: string; noFixRoundCheck?: boolean }
  /**
   * CC-323: retire every finished agent in scope that holds no work. CLI-only, like `retire`; no `force`.
   * CC-1465: `stale` scopes it to agents exited over 24 h with no worktree left, capped per call.
   */
  | { t: 'retire_finished'; spawner?: string; prefix?: string; stale?: boolean; dryRun?: boolean }
  /**
   * Hand off to a successor and end this session. NAMES NO AGENT: the subject is
   * resolved by the broker from the requesting connection, the same discipline
   * `anchor` and `parentAgentId` already follow. There is deliberately no field
   * for a target, a profile, a surface or a tool list — a teleport is a
   * continuation, and a `profile` argument would be a model authoring its own
   * privilege escalation and calling it a handoff.
   *
   * `model` is the ONE negotiable field, and it is not a privilege: an agent may
   * deliberately succeed itself onto a cheaper or stronger model. Absent means
   * "whatever this session is running on now", which is the point of teleport.
   */
  | {
      t: 'teleport'
      handoff: string
      model?: string
      remoteControl?: boolean
      /** CC-883: the caller's own read of its Claude Code argv, which a broker on another host cannot make. */
      remoteControlSeen?: boolean
      reason?: TeleportReason
      /** CC-951: the successor's surface; refused when its destination cannot run it. */
      surface?: SurfaceName
      /** CC-951: the caller's own OS, sent by its MCP process and never by the model. */
      hostPlatform?: string
      /** CC-951: launch flags the caller read from its own argv, which a broker on another host cannot. */
      launchSeen?: { channels?: string[]; permissionMode?: string; effort?: string; model?: string }
      /** CC-951: the destination machine, a config `machines` alias or a hostname; absent stays put. */
      to?: string
      /** CC-951: the caller's MCP process ends its own Claude Code on an `endSelf` plan; an older one does not. */
      endsSelf?: boolean
    }
  /**
   * Stop a countdown that has not fired yet. The human's veto, and it has no
   * MCP tool — see `docs/teleport.md` §4.2. The broker refuses it from a
   * REGISTERED connection, so the only caller left is someone at the CLI, who
   * could already retire or kill anything on a 0600 socket.
   */
  | { t: 'teleport_abort'; name: string }
  /**
   * CC-892: move the named live session to another account, resuming its same conversation there.
   * `to` is `claude`, a profile name or a config dir; `force` lifts the usage refusals only. Human-only
   * like `teleport_abort`: the broker refuses it from a REGISTERED connection. Answered with
   * `teleport_result`. CC-894: `source: 'guard'` marks the account guard's automated move, which the
   * broker records as by `account-guard` rather than the human; it still passes the human gate.
   */
  | { t: 'account_move'; name: string; to: string; force?: boolean; source?: typeof ACCOUNT_MOVE_GUARD }
  /**
   * CC-1592: `account_move`'s refusals with nothing ended, for a dry run. Its own frame, not a flag
   * on `account_move`, so a broker that predates it drops it unanswered instead of moving the
   * session. Human-only like `account_move`; answered with `teleport_result`.
   */
  | { t: 'account_move_check'; name: string; to: string; force?: boolean }
  /**
   * CC-1545: `agent-chat codex run` reached its `--wake-cap`. Names the Codex process by pid
   * and machine, since a session without `--name` has a name only the broker knows. The
   * broker refuses it from a REGISTERED connection; answered with `send_result`.
   */
  | { t: 'codex_wake_capped'; hostPid: number; host: string; cap: number }
  /**
   * CC-881: a session on another host waits here for the relaunch plan the broker cannot run
   * itself. Names no agent, like `teleport`: the subject is this connection's own registration.
   */
  | { t: 'teleport_plan_wait' }
  /**
   * CC-881: that host's report on the plan, sent before it ends its own Claude Code. Since CC-913
   * `ok` means armed, not launched: the successor is typed into the predecessor's pane once it exits.
   */
  | { t: 'teleport_launched'; agentId: string; ok: boolean; reason?: string }
  /**
   * CC-913: the armed successor could not be placed, in its predecessor's pane or beside it. Names
   * the successor and carries its landing's `landToken`, which only the caller that armed it holds;
   * refused once the successor registered. The broker retires it and tells whoever is left.
   */
  | { t: 'teleport_land_failed'; agentId: string; token: string; reason: string }
  /**
   * Pull a headless agent into a terminal window. This one DOES name an agent,
   * and that is the deliberate divergence from `teleport` above: the case it
   * exists for is an agent too blocked to ask for itself, because a headless
   * session relays no permission prompts (CC-2). It only ever widens what a human
   * can see, and the broker refuses it for anything not already headless.
   */
  | { t: 'surface'; name: string }
  /**
   * Go headless. NAMES NO AGENT, exactly as `teleport` does not: making another
   * peer's work invisible is the operation worth making unrepresentable, so there
   * is no field to ask for it.
   */
  | { t: 'background' }
  /**
   * CC-951: a host launcher announces the machine it launches on. Refused from a registered
   * session connection: a launcher is its own connection, never a session's.
   */
  | {
      t: 'host_hello'
      host: string
      platform: string
      surfaces: string[]
      proof?: string
      /** CC-1646: where a successor lands when its cwd is missing on this machine; absent from older launchers. */
      landing?: string
      /** CC-1728: the commit the launcher's dist was built from; absent when unstamped or older. */
      commit?: string
    }
  /** CC-1063: a launcher asks for the single-use nonce its next `host_hello` proof covers. */
  | { t: 'host_challenge' }
  /** CC-951: a launcher's answer to `host_probe`, `host_launch` or `host_spawn`, paired by `id`. */
  | {
      t: 'host_probe_result'
      id: string
      ok: boolean
      reason?: string
      /** CC-1472: the launcher's verdict on a probe's `resumeSession`; absent from a launcher older than it. */
      transcript?: { path: string; found: boolean }
      /** CC-1791: the model that session's transcript last shows; absent from a launcher older than it. */
      seenModel?: string
      /** CC-1646: the probed path that does not exist on the launcher's machine. */
      missing?: HostProbeMissing
    }
  | { t: 'host_launch_result'; id: string; ok: boolean; reason?: string }
  /** CC-951: the connected host launchers. */
  | { t: 'hosts' }
  /**
   * CC-1151: run one of the broker's jobs now, in the broker's own env. The frame names the job and,
   * for a heartbeat check, the seat; it carries no path, flag or env, and the broker reads nothing else.
   */
  | { t: 'job_kick'; job: JobKickName; seat?: string }
  /**
   * CC-1138: the first frame on every connection from a process that carries `AGENT_CHAT_AGENT_ID`,
   * so the broker can tell an agent's shell from the human's. Self-declared, and never answered:
   * a broker that predates it ignores it, so no client waits on it.
   */
  | { t: 'hello'; agentId: string }

/** Broker -> session. */
/** Why the broker refused a `decided` frame; `not_decider` is the identity gate. */
export type DecidedRefusal = 'not_decider' | 'not_decidable' | 'unlock_table' | 'bad_citation'

export type ServerMessage =
  /**
   * `name` is set only by a readopt, where the CLIENT did not know it — the
   * broker resolved it from the log. An ordinary register already knows the name
   * it asked for and gets nothing back.
   */
  /** `code` is set when the client must be rebuilt before the broker will serve it (CC-1728). */
  | { t: 'register_result'; ok: boolean; reason?: string; name?: string; code?: typeof PROTOCOL_TOO_OLD }
  | { t: 'subscribe_result'; ok: boolean; held: number; reason?: string }
  /**
   * Batched, because three agents starting together is one thing that happened,
   * not three interruptions. Distinct from `deliver` so a system event can never
   * be mistaken for a peer speaking.
   */
  | { t: 'system_events'; events: SystemEvent[] }
  | { t: 'status_result'; ok: boolean }
  /**
   * `claims` rides along with the roster rather than needing its own call: the
   * question a peer has when reading who is active is what they are holding, and
   * two round trips would let the two answers disagree (CC-56).
   */
  /** `slots` is the live semaphore reading (CC-139); absent from an older broker build. */
  | {
      t: 'list_result'
      sessions: SessionInfo[]
      claims?: SessionClaim[]
      slots?: { held: number; cap: number }
    }
  | { t: 'claim_result'; ok: boolean; reason?: string; claim?: SessionClaim; conflicts?: SessionClaim[] }
  | { t: 'release_result'; released: boolean }
  /**
   * `held` means the message was retained for every recipient's inbox but not
   * pushed live. It is not a failure, and the sender must not resend: the content
   * is already durable in the event log and `chat_inbox` will return it.
   */
  | {
      t: 'send_result'
      ok: boolean
      msgId?: string
      recipients: string[]
      /**
       * One entry per name the sender addressed, including the ones that took
       * nothing. Absent from replies that never had addressees to report on
       * (the human queue paths), which is why it is optional rather than empty.
       */
      results?: RecipientResult[]
      reason?: string
      held?: boolean
      /** CC-1454: a keyed retry answered from the cache; the broker did not send it again. */
      deduped?: boolean
    }
  /** `tags` is the subject's full set after the change, so a caller sees the result. */
  | { t: 'tag_result'; ok: boolean; reason?: string; subject?: string; tags: SessionTag[] }
  | { t: 'inbox_result'; messages: DeliveredMessage[]; truncated?: boolean; error?: string }
  /** `decided` lists questions the decider answered in the last 24 hours, for the human to audit. */
  | { t: 'queue_result'; items: QueueItem[]; decided?: DecidedItem[]; closed?: ClosedItem[] }
  | { t: 'decided_result'; ok: boolean; reason?: string; code?: DecidedRefusal }
  | { t: 'answer_result'; ok: boolean; reason?: string }
  | { t: 'history_result'; items: QueueItem[] }
  /**
   * `nextCursor` is what to send as the next `afterId`, computed by the broker
   * rather than inferred by the caller — because inferring it correctly needs
   * two facts a caller does not have together, and getting it wrong loses
   * messages silently, which is the failure CC-73 exists to end.
   *
   * The rule: when the read was truncated by `limit` the cursor can only
   * advance to the last message returned, since there is known backlog behind
   * it. When it was not truncated, it advances to the log head — otherwise a
   * quiet inbox would re-scan the same rows on every poll forever.
   */
  | { t: 'inbox_since_result'; messages: CursoredMessage[]; nextCursor: number }
  /** `message` is absent when no message row carries that msg_id. */
  | { t: 'message_by_id_result'; message?: StoredMessage }
  /**
   * `next` is the msgId of the last answer returned, absent when none was. An
   * `after` the log does not hold gives `error` and no rows, never a replay.
   */
  | { t: 'answers_since_result'; answers: ServiceAnswer[]; next?: string; error?: string }
  /** `session` is absent when the name has no live registration; `events` outlives it. */
  | { t: 'activity_result'; session?: SessionInfo; events: QueueItem[] }
  | { t: 'reported_result'; reported: boolean }
  | { t: 'deliver'; message: DeliveredMessage }
  /**
   * The human's verdict on a prompt this session relayed (CC-96). A push, never
   * a reply: the session never asked the broker anything, and the frame carries
   * the host's `request_id` rather than our `msg_id` because the MCP server
   * hands it straight back to Claude Code.
   *
   * Arriving late is normal and harmless. The host races this against the local
   * dialog and takes the first answer, so a verdict for a prompt already
   * answered in the terminal is simply ignored there.
   */
  | { t: 'permission_verdict'; requestId: string; behavior: PermissionBehavior }
  /**
   * CC-1059: retire of an agent on another host. A push to that agent's own connection, since the
   * broker cannot signal a pid there; its MCP process ends its own Claude Code when `agentId` is its own.
   */
  | { t: 'end_self'; agentId: string; reason: string }
  /** The immediate answer to `permission_hook`: the queue id it was filed under, or why not. */
  | { t: 'permission_hook_result'; ok: boolean; msgId?: string; reason?: string }
  /** The answer to `integrity_check`; a deny names the first changed file and the field that shows it. */
  | { t: 'integrity_result'; ok: true }
  | { t: 'integrity_result'; ok: false; reason: string; file?: string; field?: string }
  /** The answer to `integrity_relaunch`; `offBroker` marks a dir outside this broker's agents root. */
  | { t: 'integrity_relaunch_result'; ok: true; offBroker?: true }
  | { t: 'integrity_relaunch_result'; ok: false; reason: string; file?: string; field?: string }
  /** The answer to `service_ask`: the question's msg_id, or why it was not filed. */
  | { t: 'service_ask_result'; ok: boolean; msgId?: string; reason?: string }
  /**
   * `fatal` means stop, do not reconnect. It exists for exactly one case and the
   * case is not optional: a connection displaced by a resume takeover would
   * otherwise hit its reconnect ladder, replay its registration with the same
   * agentId, and take the identity straight back — two live processes trading one
   * name forever, each a legitimate holder by the takeover rule. An ordinary
   * error stays retryable; this one ends the process that received it.
   */
  /**
   * `code` makes a refusal actionable rather than merely readable. The only one
   * today is `not_registered`, which tells a client holding an identity that the
   * broker does not have it — the CC-83 recovery signal. A code is advice about
   * what to DO; `reason` stays the thing a human reads.
   */
  | { t: 'error'; reason: string; fatal?: boolean; code?: 'not_registered' }
  /**
   * `warnings` carries isolation.check()'s non-fatal output back to the
   * requesting model — "you are sharing a checkout with bob" is something it
   * should be told even though the spawn succeeded.
   */
  | ({ t: 'spawn_result' } & SpawnResultFields)
  /** CC-1059: an ok ack to `spawn_launched` is the requester's go to open the surface; nothing else is. */
  | { t: 'spawn_launched_result'; ok: boolean; reason?: string }
  /** CC-1059: the remote spawn's final verdict, sent once it registers, fails, or the attach window passes. */
  | ({ t: 'spawn_placed_result' } & SpawnResultFields)
  /** `slots` is the live semaphore reading (CC-139); absent from an older broker build. */
  | {
      t: 'agents_result'
      agents: AgentIdentity[]
      slots?: { held: number; cap: number }
      /** CC-1464: present only when the frame carried a `view` and the broker applied it. */
      hidden?: RosterHidden
      /** CC-1671 S2: present only when the frame asked; an older broker leaves it out. */
      costs?: AgentCosts
    }
  /** CC-323: `plan` holds every agent in scope; `results` one per planned retire, empty on a dry run. */
  | {
      t: 'retire_finished_result'
      ok: boolean
      reason?: string
      plan: RetirePlanEntry[]
      results: RetireResult[]
    }
  /**
   * Answered as soon as the handoff is recorded and the sequence is committed to,
   * NOT when the descendant is up: a visible predecessor has 30 seconds of
   * countdown left to run, and holding the reply that long would blow the
   * client's 5s request timeout and leave the model believing it failed.
   *
   * `name` is the predecessor's own name, restated rather than newly assigned —
   * the descendant keeps it (§5.1), so "the descendant's name" is not new
   * information. `agentId` is the descendant's, which is.
   */
  | {
      t: 'teleport_result'
      ok: boolean
      reason?: string
      name?: string
      agentId?: string
      /** Milliseconds until shutdown. Absent for a headless predecessor: there is no wait. */
      countdownMs?: number
      warnings?: string[]
      /** CC-881: the session is on another host, so its MCP process runs the relaunch plan. */
      remote?: boolean
      /** Where the successor opens: typed into this pane, a fresh surface here, or on another machine. */
      placement?: 'same-pane' | 'new-surface' | 'other-machine'
    }
  /** CC-951: `endSelf` means the successor attached, so the caller ends its own Claude Code. */
  | { t: 'teleport_plan'; ok: boolean; reason?: string; launch?: RemoteLaunch; endSelf?: true }
  | { t: 'teleport_launched_result'; ok: boolean; reason?: string }
  | { t: 'teleport_land_failed_result'; ok: boolean; reason?: string; predecessorLive?: boolean }
  /** `brokerCommit` (CC-1728): the broker's own build, so a launcher can log the drift too. */
  | { t: 'host_hello_result'; ok: boolean; reason?: string; brokerCommit?: string }
  /** CC-1063: the nonce for the next `host_hello` on this connection; HMAC it with the host's key. */
  | { t: 'host_challenge_result'; nonce: string }
  /** CC-951: broker -> launcher; does `cwd`, `configDir` and `surface` work on its machine. */
  | { t: 'host_probe'; id: string; probe: HostProbe }
  /** CC-951: broker -> launcher; launch this successor, checked on its own machine first. */
  | { t: 'host_launch'; id: string; launch: RemoteLaunch }
  /** CC-1062: broker -> launcher; launch this spawn with the shared executor; answered by `host_launch_result`. */
  | { t: 'host_spawn'; id: string; launch: RemoteLaunch }
  | { t: 'hosts_result'; hosts: HostLauncherInfo[] }
  | { t: 'job_kick_result'; ok: boolean; detail: string }
  /**
   * `surface` is where it ACTUALLY landed, which is not always what was asked
   * for: the iTerm ladder downgrades a pane or tab to a new window when the
   * anchor is gone, and a caller that reported the request rather than the
   * outcome would tell the human to look in the wrong place.
   */
  | {
      t: 'switch_result'
      ok: boolean
      reason?: string
      name?: string
      agentId?: string
      surface?: SurfaceName
      warnings?: string[]
    }

/**
 * The lifecycle an agent identity is folded into. Durable: it is a projection of
 * the event log, so it survives a broker restart in a way presence cannot.
 */
/** CC-1464: what an `agents` frame's `view` asks the broker to cut before it replies. */
/** CC-1671 S2: one measure of an agent's cost across its exits. */
export interface CostMetric {
  median: number
  p90: number
}

export interface AgentCostEstimate {
  profile: string
  role: string
  /** Exits behind the numbers. */
  exits: number
  /** `measured` is this profile and role, `profile` its exits across roles, `default` the cold start. */
  source: 'measured' | 'profile' | 'default'
  rssKb: CostMetric
  cpuCores: CostMetric
  children: CostMetric
  tmpFiles: CostMetric
}

/** A live agent's run so far; the numbers are absent until its first sample. */
export interface RunningAgentCost {
  name: string
  profile: string
  role: string
  cpuSeconds?: number
  rssPeakKb?: number
  childrenPeak?: number
  tmpFilesPeak?: number
}

export interface AgentCosts {
  running: RunningAgentCost[]
  estimates: AgentCostEstimate[]
}

export interface RosterView {
  /** Only agents spawned by this name. */
  spawner?: string
  prefix?: string
  includeFinished?: boolean
  includeRetired?: boolean
  /** Rows kept from the front of the roster, which is newest first. */
  limit?: number
}

/** CC-1464: how many rows each cut dropped, so a reader knows the page is not the whole roster. */
export interface RosterHidden {
  finished: number
  retired: number
  overLimit: number
}

export const AGENT_LIFECYCLES = ['spawning', 'live', 'detached', 'exited', 'retired'] as const

export type AgentLifecycle = (typeof AGENT_LIFECYCLES)[number]

/**
 * How an identity came to exist, and therefore how much of it to trust.
 *
 * `spawned` — the broker minted the id AND assigned the name from a launch plan,
 * then handed both to the process in its environment. Every field is
 * broker-derived.
 *
 * `adopted` — an ordinary human-started session, given an identity by the broker
 * when it registered. The id, the Claude Code session id and the cwd are still
 * broker- or host-derived, but the NAME and the BRIEF are whatever the model
 * typed into `chat_register`. That is the weaker guarantee `from` already has
 * versus `source`, and it is recorded here rather than left to convention
 * because a roster (CC-11) and an endorsement (CC-22) need to tell the two
 * apart.
 */
export const AGENT_ORIGINS = ['spawned', 'adopted'] as const

export type AgentOrigin = (typeof AGENT_ORIGINS)[number]

/**
 * A durable agent identity, produced by the A1 read model (`agents/identity.ts`).
 * Presence is deliberately NOT in here — that is the registry's job, and it is
 * ephemeral by design. The two are paired at render time, never stored together.
 *
 * The first six fields were frozen with the rest of the contract in step 2a; the
 * rest were added by A1 under the "may add fields" allowance. `isolation` and
 * `surface` are plain strings rather than IsolationName / SurfaceName because
 * they are read back out of a free-text `meta` blob, and the fold cannot promise
 * a value written by an older binary is still in either union.
 */
export interface AgentIdentity {
  agentId: string
  name: string
  profile: string
  state: AgentLifecycle
  /** Whether the name and brief are broker-assigned or self-reported. */
  origin: AgentOrigin
  spawnedBy: string
  /** CC-1466: the automation that ran the spawn as `spawnedBy`; display only. */
  launchedBy?: Launcher
  spawnedAt: number
  /** CC-1484: the broker reads it off its own fold; an `agents` reply leaves it out. */
  brief: string
  cwd: string
  isolation: string
  surface: string
  /** The uuid passed to --session-id. The resume handle. */
  sessionId: string
  /**
   * The Claude config dir this agent was launched on, resolved at spawn (CC-100).
   *
   * Recorded rather than recomputed because it is where the agent's transcript and
   * status-cache actually live: an agent spawned from a session on a dedicated
   * account writes neither under the broker's own dir, so a reader that assumes
   * `CLAUDE_CONFIG_DIR` from its own environment finds nothing and reports "not
   * written yet" forever. Empty for rows written before CC-100.
   */
  configDir?: string
  /** CC-200: the agent runs with `CLAUDE_CONFIG_DIR` unset, so its global config is `~/.claude.json`. */
  configDirUnset?: boolean
  /** CC-1059: the machine the spawn launched on; absent on rows written before it was recorded. */
  host?: string
  /** CC-959: an adopted session's current name was derived from its directory (CC-82), not chosen. */
  provisionalName?: true
  /** CC-915: `owner/name` of the worktree's GitHub origin; absent off GitHub and on older rows. */
  repo?: string
  /** CC-915: the worktree's branch. */
  branch?: string
  /** CC-915: the commit a new worktree branch was cut from; a resume onto a fresh branch replaces it. */
  base?: { sha: string; ref: string }
  /** CC-915: the task id the spawner assigned. */
  task?: string
  /** CC-915: implementer, reviewer, fix-round-N, shepherd-review, planner or other. Set on every folded identity. */
  workRole?: string
  /** CC-915: the role was read from the profile and name, not stated by the spawner. */
  workRoleInferred?: true
  /** Timestamp of the newest row referencing this identity, spawn included. */
  lastEventAt: number
  /** Timestamp of the `agent_exited` row, cleared by a resume; the reclaim grace window's start. */
  exitedAt?: number
  /** Timestamp of the newest `agent_detached` row, cleared by a resume or attach; stands in for `exitedAt` while no exit is recorded. */
  detachedAt?: number
  /**
   * How many teleports deep this identity is: 1 for one that has never
   * teleported, incrementing per hop. Broker-derived, like `teleportFrom` —
   * written by the broker from its own resolution of the predecessor, never from
   * a client-supplied field, which is what makes it lineage rather than a claim.
   */
  generation: number
  /** The immediate predecessor's agentId. The rest of the chain is a walk of these. */
  teleportFrom?: string
  /**
   * CC-1579: the name of the agent whose work this one took over, which for a teleport
   * successor is its own. `null` when the spawn row records none; absent when the row
   * cannot say (an adopted session, or a spawn row older than the field).
   */
  predecessor?: string | null
  /**
   * `failedToStart` (CC-95) separates "this agent ran and finished" from "this
   * agent never came up". Carried on the exit rather than as a sixth lifecycle
   * because the durable fact IS an exit — the process is gone and the identity is
   * terminal — and only the roster needs to say WHICH kind, which it does without
   * every consumer of `AgentLifecycle` growing a case for it.
   */
  /** CC-1671 S4: launches in a row that crashed; absent at zero. */
  crashStreak?: number
  /** CC-1671 S4: set once the streak reaches its limit, so nothing automated relaunches it. A hand resume clears it. */
  crashLoop?: {
    count: number
    code: number | null
    signal?: string
    stderrTail?: string
    at: number
  }
  exit?: {
    code: number | null
    summary: string
    costUsd?: number
    failedToStart?: boolean
    /** CC-333: written by the settle timer or a presence check, not by a recorded process exit. */
    inferred?: boolean
  }
}

/** One agent in a bulk retire's plan: retired, or skipped for `reason`. */
export interface RetirePlanEntry {
  name: string
  action: 'retire' | 'skip'
  reason?: string
  /** CC-408: set, with `duplicate`, when another unretired row holds the same name. */
  agentId?: string
  duplicate?: true
}

/** What `retire` answered for one planned agent; `reason` on success is its caveat. */
export interface RetireResult {
  name: string
  ok: boolean
  reason?: string
}

export type ReplyType = Exclude<ServerMessage['t'], 'deliver' | 'error' | 'permission_verdict' | 'end_self'>

/**
 * Frames a stream of newline-delimited JSON. Returned callback is fed raw chunks.
 * Malformed lines are reported rather than thrown, so one bad frame can't kill a connection.
 */
export function lineReader<T>(onValue: (value: T) => void, onError: (err: Error) => void) {
  let buffer = ''
  return (chunk: string | Buffer): void => {
    buffer += chunk.toString()
    let newline: number
    while ((newline = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, newline).trim()
      buffer = buffer.slice(newline + 1)
      if (!line) continue
      try {
        onValue(JSON.parse(line) as T)
      } catch (err) {
        onError(err instanceof Error ? err : new Error(String(err)))
      }
    }
  }
}

/**
 * CC-1343: a request's correlation id, echoed on the reply it gets. Replies are
 * otherwise matched to requests by type and order, which cannot tell a late reply
 * from a lost one. Optional both ways: a client that sends none gets none back,
 * and a broker that predates it echoes nothing, so either side may be older.
 */
export interface Correlated {
  rid?: number
}

export function encode(message: (ClientMessage | ServerMessage) & Correlated): string {
  return JSON.stringify(message) + '\n'
}
