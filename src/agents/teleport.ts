import { brokerHost, isLocalHost } from '../broker/host-guard.js'
import { knownMachineAliases } from './machine-registry.js'
import {
  remotePathBlocker,
  resolveDestination,
  type ConnectedLauncher,
  type DestinationSite,
} from './teleport-destination.js'
import { surfaceBlockerFor } from './surface-resolution.js'
import { randomUUID, timingSafeEqual } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import type { BrokerCore } from '../broker/core.js'
import {
  hostCarriedFlags,
  hostRemoteControl,
  psArgvReader,
  type ArgvReader,
  type CarriedFlags,
} from '../broker/host-channels.js'
import { newMsgId } from '../broker/event-log.js'
import { logEvent } from '../broker/log.js'
import {
  HUMAN,
  isInteractiveSurface,
  type AgentIdentity,
  type HostProbe,
  type HostProbeMissing,
  type IsolationName,
  type RemoteLaunch,
  type Subscription,
  type SurfaceName,
  type TeleportReason,
} from '../protocol.js'
import type { Allocation } from './isolation/index.js'
import { recordedRole } from './profiles.js'
import { seenModel } from './transcript.js'
import { seatSurfaceFor } from './seats/charter.js'
import { accountOf, recordedModel, teleportConfig, type TeleportConfig } from './teleport-config.js'
import { shepherdRowsAsync } from '../shepherd-client.js'
import { latestTeleportSection } from './seats/boot-read.js'
import { defaultAutonomyRoot } from './seats/io.js'
import { renderTeleportHandoff } from './seats/relaunch-handoff.js'
import { readSeatFile, writeTeleportState, type SeatTeleportDeps } from './seats/teleport-state.js'
import { appendSeatEvent } from './seats/seat-event-log.js'
import { brokerSeatStateSources, composeSeatState, type SeatStateSources } from './seats/seat-state-ports.js'
import {
  appendixFacts,
  renderAppendix,
  reportsSinceWrap,
  runningSpawnedBy,
  type WrapGap,
} from './teleport-appendix.js'
import { successorProvenance } from './spawn-provenance.js'
import type { AccountTarget } from './account-move.js'
import { childConfigDir, launchAccount } from './config-dir.js'
import { machineLeastUsedDir, successorAccount, type SuccessorAccount } from './least-used-seat.js'
import {
  ACCOUNT_MOVE_PREAMBLE,
  accountLabel,
  moveNote,
  realAccountMoves,
  sessionAccount,
  type AccountMoveRequest,
  type AccountMoves,
} from './teleport-account.js'
import type { AgentProfile } from './types.js'

/**
 * Teleport: a session ends itself deliberately and starts a successor that boots
 * from the current build. `docs/teleport.md` is the design. v0 had NO overlap
 * window. CC-951 adds a bounded one on the local path: the successor launches
 * first, evicts its predecessor's registration when it registers, and only then
 * is the predecessor ended. A successor reusing the predecessor's own pane still
 * waits for it to end, since a command typed into a live pane is swallowed.
 *
 * The two properties worth restating here, because both are load-bearing and
 * neither is obvious from the code alone:
 *
 * - **The request names no agent.** The subject is resolved by the socket layer
 *   from the requesting connection, the way `anchor` and `parentAgentId` already
 *   are. Nothing here takes a target, so no caller can end a process other than
 *   its own — not by a check that can erode, but because there is no field.
 * - **Abort is human-only.** The countdown is cancelled through a wire message
 *   the broker refuses from any registered connection, and no MCP tool exposes
 *   it. A descendant suppressing its predecessor's veto would turn a human
 *   safety valve into a formality.
 */

/** How long a human gets to stop a visible session ending itself. */
export const COUNTDOWN_MS = 30_000

/**
 * Refused rather than truncated, and that is the whole point of a cap here: a
 * truncated handoff loses its tail, and the tail is "what I already tried that
 * did not work" — the most expensive thing in the document to lose.
 */
export const HANDOFF_MAX_BYTES = 8 * 1024

/** How long to wait for the predecessor's socket to go before claiming its name. */
const NAME_FREE_TIMEOUT_MS = 8_000
const NAME_FREE_POLL_MS = 100

/**
 * A beat for the vacated pane's shell to get back to a prompt.
 *
 * Only matters when the descendant reuses the predecessor's pane: the command
 * is TYPED into that session, and one written while Claude Code is still tearing
 * its TUI down is swallowed — leaving a pane that just sits there, with no error
 * anywhere, which is the worst way for this to fail.
 */
export const PANE_SETTLE_MS = 750

/** CC-402: how long a reused pane waits for the predecessor's pid to exit; past the SIGKILL grace, so only a stuck kill hits it. */
export const PANE_EXIT_TIMEOUT_MS = 10_000
const PANE_EXIT_POLL_MS = 100

/** CC-881: how long a remote caller has to report its launch before the successor is released. */
export const REMOTE_LAUNCH_TIMEOUT_MS = 60_000

/** CC-913: how long an armed successor's helper may report it unplaced; well past its pane wait and two launches. */
export const LAND_WINDOW_MS = 5 * 60_000

/** CC-1451: rows a running successor's hooks write under its session id, which show it is working. */
const SUCCESSOR_ACTIVITY_KINDS = ['seat_activity', 'seat_blocked', 'seat_unblocked'] as const

/** CC-951: a successor-first predecessor waiting on its successor's attach, under one timer at a time. */
interface Arrival {
  settle: (failure: string | undefined) => void
  timer?: NodeJS.Timeout
}

export interface LandFailedReply {
  ok: boolean
  reason?: string
  /** Whether the predecessor was kept rather than retired; only on an accepted report. */
  predecessorLive?: boolean
}

/** CC-913: a helper's failure reason becomes a human notice, so it is bounded. */
const LAND_REASON_MAX = 1000

/** Thrown by a host that already told the human its successor did not start, so `finish` does not tell them twice. */
export class SuccessorNotStarted extends Error {
  override name = 'SuccessorNotStarted'
}

/** EPERM means the pid exists under another user, which still counts as running. */
const pidAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/** What every descendant is told about its own origin, in place of PEER_PREAMBLE. */
export const TELEPORT_PREAMBLE = [
  'You are the continuation of a session that handed off to you and then ended. You keep its',
  'name, its peers and its working directory, and you are running on the current build — which',
  'is why it teleported. Its handoff is your first turn: it was written by the session itself,',
  'about its own mid-flight state, and nothing verifies that it matches the disk. Trust it as a',
  'starting point and check it as you go. Your predecessor is gone; do not report back to it.',
].join(' ')

/** Put ahead of a park handoff, so the successor re-asks before it starts working (CC-135). */
export const PARK_LINE =
  'Your predecessor parked while waiting on the human. Ask the open question from its handoff first, then wait.'

/**
 * What the socket layer resolved from the requesting connection, never from the
 * request. `hostPid` is Claude Code's own pid — signalling the MCP subprocess
 * instead severs the bus and leaves a live session that no peer can reach and
 * that cannot tell (docs/teleport.md §5.1, measured).
 */
export interface TeleportSubject {
  agentId: string
  name: string
  cwd: string
  hostPid?: number
  /** The machine `hostPid` lives on; absent means unreported, which is never treated as local (CC-880). */
  host?: string
  anchor?: string
  tags: string[]
  subscriptions: Subscription[]
  /**
   * The session's own `CLAUDE_CONFIG_DIR`, resolved by the socket layer from this
   * connection's registration rather than from the request (CC-100).
   *
   * A descendant continues its predecessor's work, which means continuing to
   * spend the same account. Without it a teleport quietly moved a session onto the
   * broker's account — and for an ADOPTED session it is the only place the answer
   * exists, since there is no launch plan that ever recorded one.
   */
  configDir?: string
}

export interface TeleportRequest {
  subject: TeleportSubject
  handoff: string
  /** The one negotiable field: succeeding yourself onto a different model, on purpose. */
  model?: string
  /** Overrides argv detection, for a session that enabled Remote Control with `/remote-control` (H-12). */
  remoteControl?: boolean
  /** CC-883: what the caller read from its own argv; read here instead when absent and on this host. */
  remoteControlSeen?: boolean
  reason?: TeleportReason
  /** CC-951: the successor's surface, refused rather than replaced when the destination cannot run it. */
  surface?: SurfaceName
  /** CC-951: a remote caller's own OS, which picks its successor's default surface. */
  hostPlatform?: NodeJS.Platform
  /** CC-951: launch flags the caller read from its own argv; read here instead when on this host. */
  launchSeen?: CarriedFlags
  /** CC-951: the destination machine, an alias from config `machines` or a hostname; absent stays put. */
  to?: string
  /** CC-951: the caller's MCP process acts on an `endSelf` plan; an older one would be orphaned by it. */
  endsSelf?: boolean
  /** CC-892: resume this same conversation on another account. Only the human's `account_move` sets it. */
  account?: AccountMoveRequest
}

export interface TeleportOutcome {
  ok: boolean
  reason?: string
  name?: string
  agentId?: string
  countdownMs?: number
  warnings?: string[]
  remote?: boolean
  placement?: 'same-pane' | 'new-surface' | 'other-machine'
}

/** CC-881: what a remote caller is handed: the successor to launch, or why there is none. */
export interface RemotePlanReply {
  ok: boolean
  reason?: string
  launch?: RemoteLaunch
  /** CC-951: the successor attached, so the caller ends its own Claude Code; it launches nothing. */
  endSelf?: true
}

/** CC-881: the remote caller's report on the launch it was handed. */
export interface RemoteLaunchReport {
  /** The successor the report is about, so a report can only settle the teleport it names. */
  successor: string
  ok: boolean
  reason?: string
}

type LaunchOutcome = Omit<RemoteLaunchReport, 'successor'>

/** The predecessor's isolation, carried across rather than re-allocated (§9). */
export interface InheritedIsolation {
  allocation: Allocation
  isolation: IsolationName
  /** True when the predecessor held an agent slot, so the descendant takes exactly one too. */
  slot: boolean
}

export interface RelaunchInput {
  agentId: string
  name: string
  profile: AgentProfile
  brief: string
  cwd: string
  surface: SurfaceName
  preamble: string
  meta: Record<string, string>
  tags?: string[]
  subscriptions?: Subscription[]
  anchor?: string
  /** Land in the predecessor's own pane rather than beside it. */
  reuseAnchor?: boolean
  inherited?: InheritedIsolation
  /** For the descendant's `isolation_allocated` row, so a later release finds the real tree. */
  inheritedFrom?: string
  /** The account the predecessor was spending, carried across unchanged (CC-100). */
  configDir?: string
  /** CC-200: the predecessor ran with `CLAUDE_CONFIG_DIR` unset, so its successor does too. */
  configDirUnset?: boolean
  remoteControl?: boolean
  /** CC-951: the predecessor's channel targets beside agent-chat's own. */
  channels?: string[]
  permissionMode?: CarriedFlags['permissionMode']
  /** CC-951: the predecessor is still running and is ended only once this successor attaches. */
  successorFirst?: boolean
  /** CC-892: resume this session id rather than mint one; set only by an account move. */
  resumeSession?: string
}

/** CC-281: the successor of a human's own session has no spawner, whatever its preamble says. */
export const isAdoptedSuccessor = (input: RelaunchInput): boolean => input.meta.origin === 'adopted'

/** CC-951: one `ps` per teleport, however many flags are read from the predecessor's argv. */
function readOnce(read: ArgvReader): ArgvReader {
  const seen = new Map<number, string | undefined>()
  return pid => {
    if (!seen.has(pid)) seen.set(pid, read(pid))
    return seen.get(pid)
  }
}

/**
 * CC-951: the predecessor's `--effort` when its profile names none, so an adopted session keeps its own.
 * Its model is not decided here but in `adoptedProfile`.
 */
const withCarried = (profile: AgentProfile, carried: CarriedFlags): AgentProfile => ({
  ...profile,
  ...(profile.effort === undefined && carried.effort !== undefined ? { effort: carried.effort } : {}),
})

/**
 * CC-1611: a `spawned` subscription is not carried. The successor starts with no spawns of its own, and
 * carrying the rule kept the pre-CC-1500 spawn-time opt-in alive in every later generation of a seat.
 */
const carriedSubscriptions = (subscriptions: Subscription[]): Subscription[] =>
  subscriptions.filter(sub => !('spawnedBy' in sub.selector))

/** CC-881: a reported host that is not the broker's; its pid and its terminal are that host's to act on. */
const onAnotherHost = (subject: TeleportSubject): boolean =>
  subject.host !== undefined && !isLocalHost(subject.host)

function hostReason(subject: TeleportSubject): string {
  return (
    `${subject.name} runs on host ${subject.host ?? 'unknown'}, not on the broker's host ${brokerHost()}, ` +
    'so the broker cannot end it or relaunch it there'
  )
}

/** CC-951: where the successor lands; `platform` is known only for a launcher. */
interface Destination {
  site: DestinationSite
  host: string
  platform?: NodeJS.Platform
}

/** CC-1358: where a teleport request was turned away, so a refusal that never reaches the human still leaves a log line. */
export type RefusalStage = 'preflight' | 'route' | 'config' | 'blocker' | 'identity' | 'account'

export function refused(
  subject: Pick<TeleportSubject, 'name'>,
  stage: RefusalStage,
  logged: string,
  reason: string = logged,
): { ok: false; reason: string } {
  logEvent('teleport_refused', { name: subject.name, stage, reason: logged })
  return { ok: false, reason }
}

/** A destination, with the workspace a return leg goes back to when its landing dir is missing here (CC-1646). */
type Routed = Destination & { cwd?: string }

type Route = ({ ok: true } & Routed) | { ok: false; reason: string }

/** CC-951: fail closed on a path a launcher would otherwise be handed unchecked. */
const launchPathsBlocker = (cwd: string, configDir: string | undefined): string | undefined =>
  remotePathBlocker('working directory', cwd, os.homedir()) ??
  (configDir === undefined ? undefined : remotePathBlocker('config dir', configDir, os.homedir()))

/** One launcher's answer: done, or why not. */
export interface LauncherAnswer {
  ok: boolean
  reason?: string
  /** CC-1472: a probe's verdict on the session it was asked to resume. */
  transcript?: { path: string; found: boolean }
  /** CC-1791: the model that session's transcript last shows; absent from an older launcher. */
  seenModel?: string
  /** CC-1646: the probed path that does not exist on the launcher's machine. */
  missing?: HostProbeMissing
}

/** CC-951: the host launchers connected to this broker, as teleport uses them. */
export interface LauncherSite {
  launchers(): ConnectedLauncher[]
  /** The surfaces the named machine's launcher said it can open. */
  surfacesOn(host: string): readonly SurfaceName[]
  /** CC-1646: the landing dir the named machine's launcher announced, if any. */
  landingOn?(host: string): string | undefined
  probe(host: string, probe: HostProbe): Promise<LauncherAnswer>
  launch(host: string, launch: RemoteLaunch): Promise<LauncherAnswer>
  /** CC-1472: through the launcher's spawn executor, which a host resume needs for `--resume`; teleport never calls it. */
  spawn?(host: string, launch: RemoteLaunch, timeoutMs?: number): Promise<LauncherAnswer>
}

/** CC-1646: how far back a chain is searched for the workspace it left. */
const MAX_CHAIN_HOPS = 16

const NO_LAUNCHERS: LauncherSite = {
  launchers: () => [],
  surfacesOn: () => [],
  probe: host => Promise.resolve({ ok: false, reason: `no launcher connected on ${host}` }),
  launch: host => Promise.resolve({ ok: false, reason: `no launcher connected on ${host}` }),
}

/** CC-951: what a successor moved onto this host needs here before its predecessor may be ended. */
function missingHere(cwd: string, configDir: string | undefined): string | undefined {
  if (!fs.existsSync(cwd)) return `its working directory ${cwd}`
  if (configDir !== undefined && !fs.existsSync(configDir)) return `its config dir ${configDir}`
  return undefined
}

/**
 * CC-951: who launches the successor where `to` points, or why nobody can. The broker launches a
 * remote predecessor's successor itself once its cwd and config dir exist here; a launcher
 * checks its own machine when it is probed.
 */
function routeFor(
  req: TeleportRequest,
  isolation: string,
  configDir: string | undefined,
  launchers: ConnectedLauncher[],
  originCwd: () => string | undefined,
): Route {
  const { subject } = req
  const resolved = resolveDestination({
    to: req.to,
    callerHost: subject.host as string,
    brokerHost: brokerHost(),
    launchers,
    aliases: knownMachineAliases(),
  })
  if (!resolved.ok) return resolved
  const { site, host } = resolved.destination
  if (host === subject.host) return { ok: true, ...resolved.destination }
  // An adopted session records no isolation at all, which is the same as none.
  if (isolation !== '' && isolation !== 'none')
    return {
      ok: false,
      reason: `${subject.name} has ${isolation} isolation, which is local to ${subject.host}, so it cannot move to ${host}`,
    }
  if (onAnotherHost(subject) && req.endsSelf !== true)
    return {
      ok: false,
      reason: `agent-chat on ${subject.host} predates ending itself for a successor elsewhere; update it there`,
    }
  // A launcher checks its own machine in `probeLauncher`; only this host's disk can be read here.
  const missing = site === 'launcher' ? undefined : missingHere(subject.cwd, configDir)
  if (missing === undefined) return { ok: true, ...resolved.destination }
  const origin = fs.existsSync(subject.cwd) ? undefined : originCwd()
  if (origin === undefined || missingHere(origin, configDir) !== undefined)
    return { ok: false, reason: `${missing} does not exist on ${host}${neitherNote(subject.cwd, origin)}` }
  return { ok: true, ...resolved.destination, cwd: origin }
}

const neitherNote = (landing: string, origin: string | undefined): string =>
  origin === undefined ? '' : `, nor does ${origin}, where its chain began before landing in ${landing}`

/** What teleport borrows from the supervisor: process control and the launch path. */
export interface TeleportHost {
  inheritedIsolation(agentId: string): InheritedIsolation | undefined
  /** SIGTERM then SIGKILL, on the pid that ends Claude Code itself. */
  endSession(name: string, hostPid: number, host: string | undefined): { ok: boolean; reason?: string }
  /** Why a surface cannot launch on this broker's platform, if it cannot. */
  surfaceBlocker(surface: SurfaceName): string | undefined
  /** CC-951: the broker's OS, which picks a local successor's default surface. */
  surfacePlatform(): NodeJS.Platform
  /** CC-1203: a profile loaded through the drift check, which a teleport never takes as a new baseline. */
  loadProfile(name: string, by: string): AgentProfile | { error: string }
  relaunch(input: RelaunchInput): Promise<void>
  /** CC-951: stop tracking a predecessor that is about to be ended. */
  standDown(agentId: string): void
  /** CC-951: a successor-first successor never attached, so its predecessor keeps what it had. */
  keepPredecessor(predecessorId: string, input: RelaunchInput, reason: string): void
  /** CC-1451: whether the successor's run-agent is running on this machine; false when it cannot be told. */
  successorRunning(agentId: string): Promise<boolean>
  /** CC-951: neither the predecessor nor its successor is running, so the human is told how to start it. */
  noticeLostTeleport(input: RelaunchInput, reason: string): void
  /** CC-881: record the successor and build its launch for another host, launching nothing here; CC-1492: `launcherHost` lands on its row. */
  prepareRemoteRelaunch(input: RelaunchInput, launcherHost?: string): RemoteLaunch
  /** CC-881: the other host launched it, so the successor's execution opens. */
  confirmRemoteRelaunch(input: RelaunchInput): void
  /** CC-881: the other host did not launch it, so the successor's row is retired unused; `where` names that host. */
  releaseRemoteRelaunch(input: RelaunchInput, reason: string, where?: string): void
}

interface RemoteWait {
  plan: Promise<RemotePlanReply>
  answer: (reply: RemotePlanReply) => void
  report?: (report: LaunchOutcome) => void
}

function rearm(remote: RemoteWait): void {
  const next = remoteWait()
  remote.plan = next.plan
  remote.answer = next.answer
}

const remoteWait = (): RemoteWait => {
  let answer: (reply: RemotePlanReply) => void = () => undefined
  const plan = new Promise<RemotePlanReply>(resolve => (answer = resolve))
  return { plan, answer }
}

interface Pending {
  subject: TeleportSubject
  descendantId: string
  profile: AgentProfile
  surface: SurfaceName
  handoff: string
  inherited: InheritedIsolation | undefined
  remoteControl: boolean
  /** CC-951: read at start, while the predecessor's argv still exists. */
  carried: CarriedFlags
  reason?: TeleportReason
  /** When the predecessor's session began: the window the appendix counts inbox arrivals over. */
  since: number
  /** The predecessor's Claude session id, which names its active-work session record. */
  sessionId: string
  /** CC-1089: the open question ids the handoff named, and its `agent_handoff` row, for the appendix. */
  restated: string[]
  handoffId: number
  /** CC-863: the newest inbox row when it asked to teleport, which a seat's State block names as handled. */
  inboxThrough: string | undefined
  timer?: NodeJS.Timeout
  remote?: RemoteWait
  /** CC-913: its successor could not be placed before this predecessor was retired, so it is kept. */
  landFailed?: boolean
  /** CC-951: an asked-for surface opens fresh, never typed into the predecessor's pane. */
  surfaceRequested: boolean
  /** CC-951: the predecessor ended by itself while its successor-first successor started. */
  predecessorGone?: boolean
  /** CC-951: who launches the successor: this broker, the remote predecessor's own host, or a launcher. */
  launchSite: DestinationSite
  /** CC-951: the machine the successor lands on. */
  destination: string
  /** CC-951: a caller-site successor opens before its predecessor ends; only a caller that ends itself on `endSelf`. */
  successorFirst: boolean
  /** TP-1600 e: when a seat's successor prompt was rendered; its generation closes only once the teleport completes. */
  seatRenderedAt?: Date
  /** CC-892: the checked account move, which `finish` carries out end-first. */
  account?: PendingMove
  /** CC-1646: the launcher's landing dir, when the predecessor's cwd is missing on its machine. */
  landedCwd?: string
  /** CC-894: a `least-used` seat's successor starts on this account rather than its predecessor's. */
  leastUsed?: SuccessorAccount
}

interface ProbePaths {
  cwd: string
  configDir: string | undefined
}

/** A return leg records only where it landed: its `subject.cwd` is a landing dir, not a workspace to go back to. */
const landedMeta = (left: string, landed: string, returning: boolean): Record<string, string> =>
  returning ? { landed_cwd: landed } : { origin_cwd: left, landed_cwd: landed }

const returnNote = (origin: string): string =>
  `Your predecessor's landing dir does not exist here, so you were launched in ${origin}, the working directory your chain left.`

/** CC-1646: the cwd the successor runs in at the destination, or why it cannot run there. */
type Placement = { cwd: string } | { reason: string }

const landingNote = (origin: string, landed: string, host: string): string =>
  `Your predecessor's working directory ${origin} does not exist on ${host}, so you were launched in ` +
  `${landed}, that machine's landing dir. ${origin} is recorded on the handoff as origin_cwd.`

/** CC-892: an account move that passed every check in `begin`. */
interface PendingMove {
  from: AccountTarget
  to: AccountTarget
  by: string
  /** Where the transcript lives and the successor runs, so both read the same project dir. */
  cwd: string
}

type Refusal = { ok: false; reason: string }

/** The identity, destination and account move `begin` settles first. */
interface Placed {
  identity: AgentIdentity
  configDir: string | undefined
  route: Routed
  move: PendingMove | undefined
}

/** What `begin` knows once every refusal it can make has passed. */
interface Cleared {
  identity: AgentIdentity
  route: Routed
  move: PendingMove | undefined
  config: TeleportConfig
  remote: boolean
  worker: boolean
  /** CC-1646: the cwd the successor runs in, when it is not the predecessor's. */
  landed: string | undefined
  /** CC-894: the account a `least-used` seat's successor starts on. */
  leastUsed: SuccessorAccount | undefined
  read: ArgvReader
}

/** What the handoff write hands the pending entry. */
interface Started {
  descendantId: string
  handoffId: number
  restated: string[]
}

/** CC-892: the account a successor resumes on, and the one it left when the move went through. */
interface ResumeOn {
  target: AccountTarget
  sessionId: string
  movedFrom?: AccountTarget
}

/** CC-402: typed into the predecessor's own pane, so it can only launch once the predecessor has ended. */
const reusesPane = (entry: Pending): boolean =>
  entry.subject.anchor !== undefined && !entry.surfaceRequested && entry.launchSite !== 'launcher'

/** CC-951: the predecessor's pane is on its own host, so only a successor landing there may use it. */
const landsBesidePredecessor = (entry: Pending): boolean =>
  entry.launchSite === 'caller' || (entry.launchSite === 'broker' && entry.remote === undefined)

/** What a teleporting session is told about where its successor opens; read off the same predicates routing uses. */
const placementOf = (entry: Pending): NonNullable<TeleportOutcome['placement']> => {
  if (entry.launchSite === 'launcher' || (entry.launchSite === 'broker' && entry.remote !== undefined))
    return 'other-machine'
  return landsBesidePredecessor(entry) && entry.subject.anchor !== undefined && !entry.surfaceRequested
    ? 'same-pane'
    : 'new-surface'
}

/** CC-913: an armed successor not yet registered; only the holder of `token` may report it unplaced. */
interface Landing {
  token: string
  entry: Pending
  timer: NodeJS.Timeout
}

const sameToken = (a: string, b: string): boolean =>
  a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b))

const bytes = (text: string): number => Buffer.byteLength(text, 'utf8')

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))

/** One read shared by every caller, so the State block and In flight cost one Shepherd subprocess. */
function once<T>(read: () => Promise<T>): () => Promise<T> {
  let result: Promise<T> | undefined
  return () => (result ??= read())
}

/** The successor waits on this read, so it gets less time than burndown's. */
const TELEPORT_SHEPHERD_MS = 5_000

export interface SeatHandoffDeps extends SeatTeleportDeps {
  /** TP-1600 e: where a seat successor's state section is read from; unset reads the broker's own. */
  stateSources?: (seat: string, shepherd: SeatTeleportDeps['shepherd']) => SeatStateSources
  /** CC-894: the least-used account a declaring seat's successor starts on; unset reads this machine's. */
  leastUsedDir?: (preferDir: string | undefined) => string | undefined
}

export const defaultSeatTeleportDeps = (): SeatHandoffDeps => ({
  autonomyRoot: defaultAutonomyRoot(),
  now: () => new Date(),
  shepherd: () => shepherdRowsAsync(undefined, TELEPORT_SHEPHERD_MS),
})

export class Teleport {
  private readonly pending = new Map<string, Pending>()
  /** CC-913: armed remote successors by id, each cleared when it registers or its window ends. */
  private readonly landings = new Map<string, Landing>()
  /** CC-951: local successors whose predecessor waits on their attach; each settles once, with a failure or none. */
  private readonly arrivals = new Map<string, Arrival>()
  /** CC-951: requests past preflight and not yet pending or refused. */
  private readonly starting = new Set<string>()
  /**
   * What a successor is told once it attaches: a moved session in a pane, since a resumed pane gets no
   * prompt (CC-892), and one landed outside its predecessor's cwd (CC-1646).
   */
  private readonly attachNotes = new Map<string, { name: string; note: string }>()
  private readonly unwatch: () => void

  constructor(
    private readonly core: BrokerCore,
    private readonly host: TeleportHost,
    private readonly countdownMs: number = COUNTDOWN_MS,
    private readonly readArgv: ArgvReader = psArgvReader,
    private readonly seatTeleport: SeatHandoffDeps = defaultSeatTeleportDeps(),
    private readonly hosts: LauncherSite = NO_LAUNCHERS,
    private readonly accounts: AccountMoves = realAccountMoves(seatTeleport.autonomyRoot),
  ) {
    this.unwatch = core.onAppend(row => {
      if (row.kind !== 'agent_attached' || row.ref === undefined) return
      this.closeLanding(row.ref)
      this.arrivals.get(row.ref)?.settle(undefined)
      this.tellAttached(row.ref)
    })
  }

  /** Told after the append that announced the attach, not inside it. */
  private tellAttached(agentId: string): void {
    const pending = this.attachNotes.get(agentId)
    if (pending === undefined) return
    this.attachNotes.delete(agentId)
    setImmediate(() => this.tell(pending.name, pending.note))
  }

  /**
   * Record the handoff and commit to the sequence. Answers immediately: a
   * visible predecessor still has its countdown to run, and the model that
   * called this needs to know it succeeded long before then.
   */
  async start(req: TeleportRequest): Promise<TeleportOutcome> {
    const blocked = this.preflight(req)
    if (blocked) return refused(req.subject, 'preflight', blocked)
    // CC-892: a moved session keeps its whole transcript, the question included, and its name.
    const restated = req.account === undefined ? this.openQuestionIds(req.subject.name) : []
    // CC-951: held from preflight until the entry is pending or refused, across the launcher
    // probe's wait, so a second request for the same session cannot pass preflight meanwhile.
    this.starting.add(req.subject.agentId)
    try {
      return await this.begin(req, restated)
    } finally {
      this.starting.delete(req.subject.agentId)
    }
  }

  private async begin(req: TeleportRequest, restated: string[]): Promise<TeleportOutcome> {
    const cleared = await this.clearFor(req)
    if ('reason' in cleared) return cleared
    const entry = this.enter(req, restated, cleared)
    return this.commit(entry, cleared)
  }

  /** Every refusal `begin` makes, in order, before the handoff is written. */
  private async clearFor(req: TeleportRequest): Promise<Cleared | Refusal> {
    const { subject } = req
    const placed = this.placeFor(req)
    if ('reason' in placed) return placed
    const { identity, configDir, route, move } = placed
    const remote = onAnotherHost(subject)
    const leastUsed =
      move === undefined && !remote && route.site !== 'launcher'
        ? this.leastUsedSuccessor(subject.name, configDir)
        : undefined
    const read = readOnce(this.readArgv)
    const config = this.configFor(req, identity, route, read)
    if ('reason' in config) return config
    const landing = await this.landingFor(subject, route, config.surface, leastUsed?.dir ?? configDir)
    if ('reason' in landing) return landing
    const worker = recordedRole(this.core.agents.spawnMeta(subject.agentId)) === 'worker'
    if (worker && req.remoteControl === true)
      return refused(
        subject,
        'config',
        `${subject.name} is a worker, so its successor cannot run with Remote Control; only a coordinator may`,
      )
    return { identity, route, move, config, remote, worker, landed: landing.landed, leastUsed, read }
  }

  private placeFor(req: TeleportRequest): Placed | Refusal {
    const { subject } = req
    const identity = this.core.agents.get(subject.agentId)
    if (!identity) return refused(subject, 'identity', `no durable identity for ${subject.agentId}`)
    const { configDir } = this.configDirOf(subject)
    const route = routeFor(req, identity.isolation, configDir, this.hosts.launchers(), () =>
      this.chainOriginCwd(subject.agentId),
    )
    if (!route.ok) return refused(subject, 'route', `${route.reason}. ${subject.name} was not ended.`)
    const move = req.account === undefined ? undefined : this.accountMove(req, route, req.account)
    if (move !== undefined && 'reason' in move) return refused(subject, 'account', move.reason)
    return { identity, configDir, route, move }
  }

  private configFor(
    req: TeleportRequest,
    identity: AgentIdentity,
    route: Destination,
    read: ArgvReader,
  ): TeleportConfig | Refusal {
    const { subject } = req
    const config = teleportConfig({
      identity,
      subject,
      model: req.model,
      recorded: recordedModel(this.core.agents.spawnMeta(subject.agentId)),
      seenModel: () => this.seenModelOf(req, identity, read),
      requested: req.surface,
      seatSurface: seatSurfaceFor(readSeatFile(this.seatTeleport.autonomyRoot, subject.name), route.host),
      platform: this.platformAt(route, req.hostPlatform),
      // Who asked, as resume records its requester: the human on an account move, else the session itself.
      loadProfile: name => this.host.loadProfile(name, req.account?.by ?? subject.name),
    })
    return 'error' in config ? refused(subject, 'config', config.error) : config
  }

  /** Asks the destination whether it can run the successor, and where it would land there. */
  private async landingFor(
    subject: TeleportSubject,
    route: Routed,
    surface: SurfaceName,
    configDir: string | undefined,
  ): Promise<{ landed: string | undefined } | Refusal> {
    const placed = await this.blockerAt(route, surface, { cwd: route.cwd ?? subject.cwd, configDir })
    if ('reason' in placed) return this.cannotComplete(subject, placed.reason)
    const gone = route.site === 'launcher' ? this.goneDuringCheck(subject) : undefined
    if (gone !== undefined) return refused(subject, 'blocker', gone)
    return { landed: placed.cwd === subject.cwd ? undefined : placed.cwd }
  }

  /** Writes the handoff and holds the entry pending, the first step that cannot be refused after. */
  private enter(req: TeleportRequest, restated: string[], cleared: Cleared): Pending {
    const { subject } = req
    const { route, move, landed } = cleared
    const descendantId = newMsgId()
    const handoffId = this.recordHandoff(req, descendantId, restated, cleared)
    const entry = this.pendingEntry(req, { descendantId, handoffId, restated }, cleared)
    this.pending.set(subject.agentId, entry)
    if (landed !== undefined)
      this.attachNotes.set(descendantId, {
        name: subject.name,
        note: route.cwd === undefined ? landingNote(subject.cwd, landed, route.host) : returnNote(landed),
      })
    logEvent('teleport_started', {
      name: subject.name,
      from: subject.agentId,
      to: descendantId,
      ...(move === undefined ? {} : { account_by: move.by }),
      ...(req.reason === undefined ? {} : { reason: req.reason }),
    })
    return entry
  }

  private recordHandoff(
    req: TeleportRequest,
    descendantId: string,
    restated: string[],
    { route, move, landed }: Cleared,
  ): number {
    const { subject } = req
    // Stored verbatim, and the broker templates nothing: the moment it does, a
    // handoff becomes a form to fill in and stops being what the session knew.
    return this.core.append({
      kind: 'agent_handoff',
      actor: subject.name,
      ref: subject.agentId,
      body: req.handoff,
      meta: {
        successor: descendantId,
        ...(req.reason === undefined ? {} : { reason: req.reason }),
        ...(restated.length === 0 ? {} : { questions: restated.join(',') }),
        ...(move === undefined ? {} : { account_to: move.to.dir, account_by: move.by }),
        ...(landed === undefined ? {} : landedMeta(subject.cwd, landed, route.cwd !== undefined)),
      },
    }).id
  }

  private pendingEntry(
    req: TeleportRequest,
    { descendantId, handoffId, restated }: Started,
    { identity, route, move, config, remote, worker, landed, leastUsed, read }: Cleared,
  ): Pending {
    const { subject } = req
    return {
      subject,
      descendantId,
      handoff: req.handoff,
      restated,
      handoffId,
      profile: config.profile,
      surface: config.surface,
      surfaceRequested: config.requested,
      // CC-881: a remote predecessor's pid names a process on its own host, not one here.
      // CC-951: a successor on another machine stands in no tree and holds no slot here.
      inherited:
        remote || route.site === 'launcher' ? undefined : this.host.inheritedIsolation(subject.agentId),
      // CC-163: a worker's successor never inherits Remote Control, even one its argv shows.
      remoteControl: worker
        ? false
        : (req.remoteControl ?? this.carriedRemoteControl(req, config.profile, read)),
      carried: this.carriedFlags(req, remote, read),
      // CC-951: a remote predecessor waits on this whichever site launches, since only it can end itself.
      ...(remote ? { remote: remoteWait() } : {}),
      launchSite: route.site,
      destination: route.host,
      successorFirst: config.requested && req.endsSelf === true,
      since: identity.spawnedAt,
      sessionId: identity.sessionId,
      inboxThrough: this.inboxCursor(subject.name),
      ...(req.reason === undefined ? {} : { reason: req.reason }),
      ...(move === undefined ? {} : { account: move }),
      ...(landed === undefined ? {} : { landedCwd: landed }),
      ...(leastUsed === undefined ? {} : { leastUsed }),
    }
  }

  /** Answers the caller, and starts the countdown or, with no one to veto it, the sequence itself. */
  private commit(entry: Pending, { identity, move, config, remote }: Cleared): TeleportOutcome {
    const { subject } = entry
    const warnings = this.warningsFor(identity, subject.name)
    const result: TeleportOutcome = {
      ok: true,
      name: subject.name,
      agentId: entry.descendantId,
      ...(warnings.length > 0 ? { warnings } : {}),
      ...(remote ? { remote: true } : {}),
      placement: placementOf(entry),
    }
    // A headless predecessor has no pane and no human watching it in the moment,
    // so a countdown would be latency bought in exchange for a veto nobody is
    // positioned to exercise. The asymmetry is deliberate; see §4.2. An account move
    // comes from the human, who is the veto, so it gets none either (CC-892).
    if (!config.visible || move !== undefined) {
      void this.finish(subject.agentId)
      return result
    }
    this.notifyCountdown(subject.name)
    entry.timer = setTimeout(() => void this.finish(subject.agentId), this.countdownMs)
    entry.timer.unref?.()
    return { ...result, countdownMs: this.countdownMs }
  }

  /**
   * CC-951: the launcher probe is a wait, and the predecessor can disconnect, be taken over or
   * retire during it. Only one that still holds its name on a live connection gets a handoff, and
   * from the same Claude Code: the end step signals `subject.hostPid`, which a reconnect with the
   * same identity from another process would leave running.
   */
  private goneDuringCheck(subject: TeleportSubject): string | undefined {
    const { registry, agents } = this.core
    const conn = registry.connFor(subject.name)
    const holder = conn === undefined ? undefined : registry.entryFor(conn)
    const sameProcess = holder?.agentId === subject.agentId && holder.hostPid === subject.hostPid
    if (sameProcess && agents.get(subject.agentId)?.state !== 'retired') return undefined
    return `${subject.name} disconnected or was replaced while its destination was checked, so it was not teleported`
  }

  /** CC-951: the OS the successor launches on, which picks its default surface. */
  private platformAt(
    route: Destination,
    callerPlatform: NodeJS.Platform | undefined,
  ): NodeJS.Platform | undefined {
    if (route.site === 'caller') return callerPlatform
    if (route.site === 'launcher') return route.platform
    return this.host.surfacePlatform()
  }

  /**
   * CC-880/CC-951: why the destination cannot run this successor, asked before anyone is ended.
   * The caller checks its own host; a launcher is asked about its machine's paths and surfaces.
   */
  private async blockerAt(route: Destination, surface: SurfaceName, paths: ProbePaths): Promise<Placement> {
    const here = { cwd: paths.cwd }
    if (route.site === 'caller') return here
    const blocked =
      route.site === 'broker' ? this.host.surfaceBlocker(surface) : this.launcherBlocker(route, surface)
    if (blocked !== undefined) return { reason: blocked }
    return route.site === 'broker' ? here : this.probeLauncher(route.host, surface, paths)
  }

  private launcherBlocker(route: Destination, surface: SurfaceName): string | undefined {
    const platformBlock =
      route.platform === undefined ? undefined : surfaceBlockerFor(surface, route.platform)
    if (platformBlock !== undefined) return platformBlock
    if (!this.hosts.surfacesOn(route.host).includes(surface))
      return `the launcher on ${route.host} cannot open a ${surface} surface`
    return undefined
  }

  /** CC-1646: a cwd missing on the launcher's machine falls back to the landing dir it announced. */
  private async probeLauncher(host: string, surface: SurfaceName, paths: ProbePaths): Promise<Placement> {
    const answer = await this.probeAt(host, surface, paths)
    if (answer.ok) return { cwd: paths.cwd }
    const reason = answer.reason ?? `the launcher on ${host} refused`
    const landing = answer.missing === 'cwd' ? this.hosts.landingOn?.(host) : undefined
    if (landing === undefined || landing === paths.cwd) return { reason }
    const landed = await this.probeAt(host, surface, { ...paths, cwd: landing })
    if (landed.ok) return { cwd: landing }
    return { reason: `${reason}, and its landing dir ${landing}: ${landed.reason ?? 'refused'}` }
  }

  private probeAt(host: string, surface: SurfaceName, paths: ProbePaths): Promise<LauncherAnswer> {
    const badPath = launchPathsBlocker(paths.cwd, paths.configDir)
    if (badPath !== undefined) return Promise.resolve({ ok: false, reason: badPath })
    const probe: HostProbe = {
      cwd: paths.cwd,
      surface,
      ...(paths.configDir ? { configDir: paths.configDir } : {}),
    }
    return this.hosts.probe(host, probe)
  }

  /**
   * CC-1646 D2: the workspace this chain left when a handoff landed it in a launcher's landing dir,
   * found by walking `teleport_from` back to the nearest handoff that recorded one.
   */
  private chainOriginCwd(agentId: string): string | undefined {
    let id = agentId
    for (let hops = 0; hops < MAX_CHAIN_HOPS; hops++) {
      const from = this.core.agents.get(id)?.teleportFrom
      if (from === undefined) return undefined
      const handoff = this.core.events
        .agentEventsFor(from)
        .findLast(row => row.kind === 'agent_handoff' && row.meta.successor === id)
      if (handoff?.meta.origin_cwd !== undefined) return handoff.meta.origin_cwd
      id = from
    }
    return undefined
  }

  /** CC-863: the handoff is already stored when this runs, so a failed read drops the cursor and never the teleport. */
  private inboxCursor(name: string): string | undefined {
    try {
      return this.core.events.inboxFor(name, 1)[0]?.msgId
    } catch (err) {
      logEvent('teleport_inbox_cursor_failed', { name, error: (err as Error).message })
      return undefined
    }
  }

  /** CC-883: a coordinator seat runs with Remote Control (10-06 plan D6); anyone else keeps what it launched with. */
  private carriedRemoteControl(req: TeleportRequest, profile: AgentProfile, read: ArgvReader): boolean {
    if (profile.remoteControl === true) return true
    if (readSeatFile(this.seatTeleport.autonomyRoot, req.subject.name) !== undefined) return true
    return req.remoteControlSeen ?? this.predecessorRemoteControl(req.subject, read)
  }

  /** CC-951: this host's own read of a local predecessor's argv wins over what its MCP process reported. */
  private carriedFlags(req: TeleportRequest, remote: boolean, read: ArgvReader): CarriedFlags {
    const local = remote ? undefined : hostCarriedFlags(req.subject.hostPid, read)
    return local ?? req.launchSeen ?? { channels: [] }
  }

  /**
   * CC-1166/CC-1791: a remote session's own report beats a transcript here, which can only be a copy.
   * The transcript is looked for under the session's OWN account, which may not be the broker's (CC-100).
   * Argv comes last: it shows the launch model, not one switched to since.
   */
  private seenModelOf(req: TeleportRequest, identity: AgentIdentity, read: ArgvReader): string | undefined {
    const { subject } = req
    const reported = req.launchSeen?.model
    const transcript = () => seenModel(subject.cwd, identity.sessionId, accountOf(subject, identity))
    if (onAnotherHost(subject)) return reported ?? transcript()
    return transcript() ?? reported ?? hostCarriedFlags(subject.hostPid, read)?.model
  }

  /** Read now, while the predecessor is still running: once it ends there is no argv left to read. */
  private predecessorRemoteControl(subject: TeleportSubject, read: ArgvReader): boolean {
    if (onAnotherHost(subject)) return false
    const found = hostRemoteControl(subject.hostPid, read)
    if (found === undefined)
      logEvent('teleport_remote_control_unknown', {
        name: subject.name,
        reason: `could not read the argv of pid ${subject.hostPid}; successor starts without Remote Control`,
      })
    return found ?? false
  }

  /**
   * CC-880: a teleport this broker cannot finish is refused up front, to the caller and to the
   * human, because failing after the predecessor ended is silent and leaves nobody in the session.
   */
  private cannotComplete(subject: TeleportSubject, why: string, log = true): { ok: false; reason: string } {
    const reason = `teleport cannot be completed: ${why}. ${subject.name} was not ended.`
    this.core.append({
      kind: 'notice',
      actor: 'agent-chat',
      target: HUMAN,
      body: `${subject.name} asked to teleport and the broker refused: ${why}`,
    })
    return log ? refused(subject, 'blocker', why, reason) : { ok: false, reason }
  }

  /** Everything checkable before the handoff is written and the sequence is entered. */
  private preflight(req: TeleportRequest): string | undefined {
    const { subject } = req
    if (this.pending.has(subject.agentId) || this.starting.has(subject.agentId))
      return `${subject.name} is already teleporting`
    // Without it there is no way to end the predecessor that does not sever the
    // bus and leave a live session no peer can reach — the failure §5.1 measured.
    // Every current client sends it on `register`; an older one does not, and
    // teleporting from one would produce two live processes on one name.
    if (subject.hostPid === undefined)
      return (
        'this session did not report the pid of Claude Code itself, so the broker cannot end it ' +
        'without severing the bus and leaving it running. Its MCP server predates teleport — ' +
        'restart the session (or run /mcp reconnect) and try again.'
      )

    // CC-881: a reported other host runs its own relaunch; an unreported one cannot, so it is refused.
    if (subject.host === undefined) return this.cannotComplete(subject, hostReason(subject), false).reason

    const size = bytes(req.handoff)
    if (size > HANDOFF_MAX_BYTES)
      return (
        `handoff is ${size} bytes, over the ${HANDOFF_MAX_BYTES}-byte cap. It is refused rather ` +
        'than truncated, because truncation would drop the end — what you already tried, who you ' +
        'owe a reply to, and what to read first. Point at files with @-prefixed absolute paths ' +
        'instead of pasting their contents.'
      )

    return undefined
  }

  /**
   * CC-1503: every open question moves with the name, so teleport never refuses on one.
   * Answers are addressed to the asker's name, which the successor keeps; one landing
   * while it is dark is held for it (CC-301), and the broker appendix lists each id and
   * its text in the successor's first turn (CC-524), so the handoff need not restate them.
   */
  private openQuestionIds(name: string): string[] {
    return this.core.events.openQuestions(name).map(q => q.msgId)
  }

  /**
   * Warn-only, per D5. Unread inbox items stay addressed to the name, and the
   * descendant keeps the name — so `chat_inbox` still returns them after the
   * hop. Refusing on them would make teleport unreachable for exactly the agents
   * people are actively talking to.
   */
  private warningsFor(identity: AgentIdentity, name: string): string[] {
    const arrived = this.core.events.inboxCountSince(name, identity.spawnedAt)
    if (arrived === 0) return []
    return [
      `${arrived} message(s) arrived for ${name} during this session. They stay addressed to the ` +
        'name, so your successor can read them with chat_inbox — but it will not know which you ' +
        'had already handled. Say so in the handoff.',
      ...this.wrapWarning(identity, name),
    ]
  }

  /**
   * CC-524: a wrap records what the session knew when it ran, so a report that arrived later is in no record.
   * The handoff is already stored when this runs, so a failed read drops the warning and never the teleport.
   */
  private wrapWarning(identity: AgentIdentity, name: string): string[] {
    const gap = this.wrapGap(identity, name)
    if (gap === undefined) return []
    return [
      `${gap.reports} agent report(s) arrived after your last active-work wrap ` +
        `(${new Date(gap.wrapAt).toISOString()}), so no session record holds them. Your successor ` +
        'is told the count, not what they said.',
    ]
  }

  private wrapGap(identity: AgentIdentity, name: string): WrapGap | undefined {
    try {
      return reportsSinceWrap(this.core.agents, this.core.events, { name, sessionId: identity.sessionId })
    } catch (err) {
      logEvent('teleport_wrap_check_failed', { name, error: (err as Error).message })
      return undefined
    }
  }

  /**
   * Tell a session something it MUST act on, and actually deliver it.
   *
   * Found live: an abort was appended as a `notice` targeted at the session and
   * the session never saw it. Notices are not pushed, and `notice` is not an
   * inbox kind either — so the predecessor sat there believing it was about to
   * be shut down, which is the one thing an abort exists to stop it believing.
   * A `message` from `agent-chat` is delivered on the next turn and survives in
   * the inbox if the session is mid-turn when it lands.
   */
  private tell(name: string, body: string): void {
    const { msgId } = this.core.append({ kind: 'message', actor: 'agent-chat', target: name, body })
    this.core.deliverTo(name, { msgId, from: 'agent-chat', text: body, at: Date.now() })
  }

  private notifyCountdown(name: string): void {
    this.core.append({
      kind: 'notice',
      actor: 'agent-chat',
      target: HUMAN,
      body:
        `${name} is teleporting: it will be shut down in ${Math.round(this.countdownMs / 1000)}s and ` +
        `reopened from the current build, keeping its name. Stop it with: agent-chat teleport abort ${name}`,
    })
  }

  /** CC-1754: a teleport of this agent is requested or under way, so nothing else may end it. */
  underWay(agentId: string): boolean {
    return this.pending.has(agentId) || this.starting.has(agentId) || this.landings.has(agentId)
  }

  /**
   * The human's veto. Resolved by name because that is what a human has in front
   * of them; there is no agent-facing path to here (see the header).
   */
  abort(name: string): { ok: boolean; reason?: string } {
    for (const [agentId, entry] of this.pending) {
      if (entry.subject.name !== name) continue
      if (entry.timer === undefined)
        return { ok: false, reason: `${name}'s teleport is already under way and cannot be stopped` }
      clearTimeout(entry.timer)
      this.pending.delete(agentId)
      entry.remote?.answer({ ok: false, reason: 'the human aborted this teleport' })
      this.tell(name, 'Your teleport was aborted by the human. You are still live, still on the old build.')
      logEvent('teleport_aborted', { name, agentId })
      return { ok: true }
    }
    return { ok: false, reason: `no teleport is counting down for "${name}"` }
  }

  private async finish(agentId: string): Promise<void> {
    const entry = this.pending.get(agentId)
    if (entry === undefined) return
    delete entry.timer
    if (entry.remote !== undefined && entry.launchSite === 'caller')
      return this.finishRemote(entry, entry.remote)
    // CC-892: end-first even with a surface asked for, since the successor resumes the same session id.
    if (entry.account !== undefined) return this.finishInPane(entry)
    if (reusesPane(entry) && entry.remote === undefined) return this.finishInPane(entry)
    return this.finishSuccessorFirst(entry)
  }

  /**
   * CC-951: launch the successor, wait for it to attach (its registration evicts the
   * predecessor's), then stand down and end the predecessor. A successor that never
   * attaches is retired and the predecessor, never signalled, is told it is still live.
   */
  private async finishSuccessorFirst(entry: Pending): Promise<void> {
    const successorId = entry.descendantId
    const arrival = this.awaitArrival(successorId)
    // CC-1451: the launch keeps its own bound, so a slow launch does not eat the land window.
    const launchBound = `its successor did not finish launching within ${LAND_WINDOW_MS / 1000}s`
    this.armArrival(successorId, LAND_WINDOW_MS, () => this.successorFailed(successorId, launchBound))
    let input: RelaunchInput | undefined
    try {
      input = { ...this.relaunchFor(entry, false, await this.briefFor(entry)), successorFirst: true }
      await this.launchSuccessor(entry, input)
      this.openLandWindow(entry)
    } catch (err) {
      // A host that throws `SuccessorNotStarted` already settled the arrival through
      // `successorFailed`. A skipped retry no longer throws (CC-602): it tracks the successor.
      if (!(err instanceof SuccessorNotStarted))
        this.successorFailed(entry.descendantId, (err as Error).message)
    }
    const failure = await arrival
    if (failure === undefined) return this.endPredecessor(entry)
    if (this.predecessorRunning(entry)) return this.keepPredecessor(entry, input, failure)
    this.predecessorLost(entry, input, failure)
  }

  private launchSuccessor(entry: Pending, input: RelaunchInput): Promise<void> {
    if (entry.launchSite !== 'launcher') return this.host.relaunch(input)
    return this.launchOnHost(entry.destination, input)
  }

  /**
   * CC-951: the successor's row is recorded here and its launch handed to the launcher on its
   * machine, with the cwd and account it checked in the probe. A refusal releases the row.
   */
  private async launchOnHost(host: string, input: RelaunchInput): Promise<void> {
    const badPath = launchPathsBlocker(input.cwd, input.configDir)
    if (badPath !== undefined) throw new Error(`not handed to the launcher on ${host}: ${badPath}`)
    const launch: RemoteLaunch = {
      ...this.host.prepareRemoteRelaunch(input, host),
      cwd: input.cwd,
      ...(input.configDir === undefined ? {} : { configDir: input.configDir }),
    }
    const answer = await this.hosts.launch(host, launch)
    if (answer.ok) return this.host.confirmRemoteRelaunch(input)
    const reason = `the launcher on ${host} did not launch it: ${answer.reason ?? 'no reason given'}`
    this.host.releaseRemoteRelaunch(input, reason, `the launcher on ${host}`)
    throw new Error(reason)
  }

  /** CC-951: the supervisor saw the predecessor's own exit while its successor started. */
  predecessorExited(agentId: string): void {
    const entry = this.pending.get(agentId)
    if (entry !== undefined) entry.predecessorGone = true
  }

  /** A remote predecessor's pid is on its own host, so its connection is the only sign of it here. */
  private predecessorRunning(entry: Pending): boolean {
    if (entry.remote !== undefined) return this.core.registry.connFor(entry.subject.name) !== undefined
    return entry.predecessorGone !== true && pidAlive(entry.subject.hostPid as number)
  }

  /**
   * CC-951: both are gone, as in a v0 teleport whose successor failed. The predecessor
   * retires, the successor's row is kept so its relaunch script can still start it, and
   * the human, the only party left, is told.
   */
  private predecessorLost(entry: Pending, input: RelaunchInput | undefined, reason: string): void {
    const { subject } = entry
    this.pending.delete(subject.agentId)
    this.core.append({ kind: 'agent_stood_down', actor: subject.name, ref: subject.agentId })
    this.host.standDown(subject.agentId)
    this.retirePredecessor(entry, { ok: true })
    if (input !== undefined) return this.host.noticeLostTeleport(input, reason)
    this.noticeUnplaced(subject.name, reason)
    logEvent('teleport_failed', { name: subject.name, from: subject.agentId, reason })
  }

  /** The successor holds the name now, so the predecessor is ended without waiting for it to free. */
  private endPredecessor(entry: Pending): void {
    const { subject } = entry
    this.core.append({ kind: 'agent_stood_down', actor: subject.name, ref: subject.agentId })
    this.host.standDown(subject.agentId)
    this.retirePredecessor(entry, this.endSession(entry))
    this.pending.delete(subject.agentId)
    this.completed(entry)
  }

  /**
   * CC-951: a remote predecessor ends itself on `endSelf`. It is answered on the successor's attach,
   * before the socket layer closes the connection the successor's registration evicted.
   */
  private endSession(entry: Pending): { ok: boolean; reason?: string } {
    const { subject } = entry
    if (entry.remote !== undefined) {
      entry.remote.answer({ ok: true, endSelf: true })
      return { ok: true }
    }
    if (entry.predecessorGone === true) return { ok: true }
    return this.host.endSession(subject.name, subject.hostPid as number, subject.host)
  }

  private retirePredecessor(entry: Pending, ended: { ok: boolean; reason?: string }): void {
    const { subject } = entry
    this.core.append({
      kind: 'agent_retired',
      actor: 'agent-chat',
      target: subject.name,
      ref: subject.agentId,
      body: 'superseded by teleport',
      ...(ended.ok ? {} : { meta: { shutdown: ended.reason ?? 'failed' } }),
    })
  }

  /** Fail closed: the predecessor was never signalled, so its successor's row retires and it carries on. */
  private keepPredecessor(entry: Pending, input: RelaunchInput | undefined, reason: string): void {
    const { subject, descendantId } = entry
    this.pending.delete(subject.agentId)
    if (this.core.agents.get(descendantId)?.state === 'spawning')
      this.core.append({
        kind: 'agent_retired',
        actor: 'agent-chat',
        target: subject.name,
        ref: descendantId,
        body: `teleport successor did not start: ${reason}`,
      })
    if (input !== undefined) this.host.keepPredecessor(subject.agentId, input, reason)
    entry.remote?.answer({ ok: false, reason })
    this.tell(subject.name, `Your teleport did not happen: ${reason}. You are still live, on the old build.`)
    logEvent('teleport_failed', { name: subject.name, from: subject.agentId, reason, kept: true })
  }

  /**
   * CC-951: settles with a failure reason, or undefined once the successor's `agent_attached` row
   * lands. It waits unbounded until the caller arms a timer with `armArrival`.
   */
  private awaitArrival(agentId: string): Promise<string | undefined> {
    return new Promise(resolve => {
      const arrival: Arrival = {
        settle: failure => {
          clearTimeout(arrival.timer)
          this.arrivals.delete(agentId)
          resolve(failure)
        },
      }
      this.arrivals.set(agentId, arrival)
    })
  }

  /** CC-1451: replaces the arrival's timer; a no-op once it has settled. */
  private armArrival(agentId: string, ms: number, expire: () => void): void {
    const arrival = this.arrivals.get(agentId)
    if (arrival === undefined) return
    clearTimeout(arrival.timer)
    arrival.timer = setTimeout(expire, ms)
    arrival.timer.unref?.()
  }

  /** CC-1451: the land window runs from the end of the launch, never from before it. */
  private openLandWindow(entry: Pending): void {
    const opened = Date.now()
    this.armArrival(entry.descendantId, LAND_WINDOW_MS, () => void this.landWindowEnded(entry, opened))
  }

  /**
   * CC-1451: a successor whose register frame is late (a blocked broker loop drains it minutes
   * after it was sent) is still running, so it gets one more window before it is stopped.
   */
  private async landWindowEnded(entry: Pending, opened: number): Promise<void> {
    const successorId = entry.descendantId
    const alive = await this.successorAlive(successorId, opened)
    if (!this.arrivals.has(successorId)) return
    if (!alive)
      return void this.successorFailed(
        successorId,
        `its successor did not register within ${LAND_WINDOW_MS / 1000}s`,
      )
    logEvent('teleport_land_extended', {
      name: entry.subject.name,
      from: entry.subject.agentId,
      to: successorId,
    })
    const failure = `its running successor did not register within ${(2 * LAND_WINDOW_MS) / 1000}s`
    this.armArrival(successorId, LAND_WINDOW_MS, () => this.successorFailed(successorId, failure))
  }

  /** CC-1451: its run-agent is running, or its hooks wrote a row under its session id since `since`. */
  private async successorAlive(agentId: string, since: number): Promise<boolean> {
    const sessionId = this.core.agents.get(agentId)?.sessionId ?? ''
    const active =
      sessionId !== '' &&
      SUCCESSOR_ACTIVITY_KINDS.some(
        kind => (this.core.events.lastAgentEventAt(sessionId, kind) ?? 0) >= since,
      )
    return active || (await this.host.successorRunning(agentId))
  }

  /** CC-951: the host found a successor-first successor dead before it attached; false when nothing waits on it. */
  successorFailed(agentId: string, reason: string): boolean {
    const arrival = this.arrivals.get(agentId)
    if (arrival === undefined) return false
    arrival.settle(reason)
    return true
  }

  /**
   * Stand down, end the predecessor, then launch the descendant into the pane it
   * just freed. This order stays for pane reuse (CC-402): a command typed while the
   * predecessor still owns its pane is swallowed. Step 3 appends `agent_retired`
   * DIRECTLY rather than calling `Supervisor.retire`, which would also release the
   * isolation the descendant is about to stand in.
   */
  private async finishInPane(entry: Pending): Promise<void> {
    const { subject } = entry
    const agentId = subject.agentId
    this.core.append({ kind: 'agent_stood_down', actor: subject.name, ref: agentId })
    // Non-null because `preflight` refuses a subject without one, and a pending
    // entry only exists once preflight has passed.
    const ended = this.host.endSession(subject.name, subject.hostPid as number, subject.host)
    await this.waitForNameFree(subject.name)
    this.retirePredecessor(entry, ended)

    try {
      const paneFree = await this.waitForPaneFree(subject)
      if (entry.account !== undefined && !paneFree) return this.moveHeld(entry, entry.account)
      const input =
        entry.account === undefined
          ? this.relaunchFor(entry, paneFree, await this.briefFor(entry))
          : this.movedRelaunch(entry, entry.account, paneFree && reusesPane(entry))
      await this.host.relaunch(input)
      this.completed(entry)
    } catch (err) {
      if (err instanceof SuccessorNotStarted) return
      // The one genuinely bad state this feature can reach: predecessor gone,
      // descendant never started. Nobody is left inside the session to notice,
      // so it goes to the only party outside it.
      const reason = (err as Error).message
      this.core.append({
        kind: 'notice',
        actor: 'agent-chat',
        target: HUMAN,
        body: `${subject.name} shut down for a teleport and its successor failed to start: ${reason}`,
      })
      logEvent('teleport_failed', { name: subject.name, from: agentId, reason })
    } finally {
      this.pending.delete(agentId)
    }
  }

  /** CC-881: the plan a remote caller waits on; refused when this session is not teleporting from another host. */
  remotePlan(agentId: string): Promise<RemotePlanReply> {
    const remote = this.pending.get(agentId)?.remote
    if (remote === undefined)
      return Promise.resolve({
        ok: false,
        reason: 'no teleport from another host is pending for this session',
      })
    return remote.plan
  }

  /** CC-881: the caller's report, accepted only while a handed-out plan awaits one. */
  remoteLaunched(agentId: string, report: RemoteLaunchReport): { ok: boolean; reason?: string } {
    const entry = this.pending.get(agentId)
    const remote = entry?.remote
    // One winner: the timeout clears `report`, so a late report is refused here and never acted on.
    if (remote?.report === undefined || entry?.descendantId !== report.successor)
      return { ok: false, reason: 'no teleport launch is awaiting a report for that successor' }
    remote.report(report)
    return { ok: true }
  }

  /**
   * CC-913: an armed successor its host could not place, reported with the landing's token by the
   * helper or the caller that armed it. Its row is retired so the name frees. The predecessor is kept
   * and told only when it sent this itself and is not yet retired; otherwise the human is told.
   */
  landFailed(agentId: string, token: string, reason: string, from?: string): LandFailedReply {
    const landing = this.landings.get(agentId)
    if (landing === undefined || !sameToken(landing.token, token))
      return { ok: false, reason: 'no armed teleport landing matches that successor and token' }
    this.closeLanding(agentId)
    const successor = this.core.agents.get(agentId)
    if (successor === undefined || successor.state !== 'spawning')
      return { ok: false, reason: 'that successor already registered, so it did start' }
    const said = reason.slice(0, LAND_REASON_MAX)
    const { entry } = landing
    const { name, agentId: predecessorId } = entry.subject
    this.core.append({
      kind: 'agent_retired',
      actor: 'agent-chat',
      target: name,
      ref: agentId,
      body: `teleport successor not placed on its caller's host: ${said}`,
    })
    logEvent('teleport_failed', { name, from: predecessorId, reason: said, remote: true })
    // CC-951: a successor-first predecessor was never ended, and `keepPredecessor` tells it so.
    if (this.successorFailed(agentId, said)) return { ok: true, predecessorLive: true }
    // Only the predecessor's own connection proves it is alive: the helper reports after its pid exited.
    const predecessorLive = from === predecessorId && this.pending.get(predecessorId) === entry
    if (predecessorLive) {
      entry.landFailed = true
      this.tell(name, `Your teleport did not happen: ${said}. You are still live, on the old build.`)
    } else this.noticeUnplaced(name, said)
    return { ok: true, predecessorLive }
  }

  private noticeUnplaced(name: string, reason: string): void {
    this.core.append({
      kind: 'notice',
      actor: 'agent-chat',
      target: HUMAN,
      body: `${name} shut down for a teleport and its successor failed to start: ${reason}`,
    })
  }

  private openLanding(entry: Pending, token: string): void {
    const timer = setTimeout(() => this.landings.delete(entry.descendantId), LAND_WINDOW_MS)
    timer.unref?.()
    this.landings.set(entry.descendantId, { token, entry, timer })
  }

  private closeLanding(agentId: string): void {
    const landing = this.landings.get(agentId)
    if (landing === undefined) return
    clearTimeout(landing.timer)
    this.landings.delete(agentId)
  }

  /**
   * CC-881: the broker can neither signal nor open a terminal on another host, so it records the
   * successor, hands its launch to the caller and waits for the report. The predecessor stands
   * down only once its host says the successor launched; anything else releases the successor.
   */
  private async finishRemote(entry: Pending, remote: RemoteWait): Promise<void> {
    const { subject } = entry
    let input: RelaunchInput
    let launch: RemoteLaunch
    try {
      input = this.relaunchFor(entry, false, await this.briefFor(entry))
      launch = {
        ...this.host.prepareRemoteRelaunch(input, subject.host),
        landToken: randomUUID(),
        // CC-951: an asked-for surface from a caller that ends itself; otherwise the helper lands after the exit (CC-913).
        ...(entry.successorFirst ? { successorFirst: true as const } : {}),
      }
    } catch (err) {
      return this.remoteFailed(entry, undefined, (err as Error).message)
    }
    const report = await this.awaitReport(remote, launch)
    if (!report.ok) return this.remoteFailed(entry, input, report.reason ?? 'no reason given')
    this.host.confirmRemoteRelaunch(input)
    this.openLanding(entry, launch.landToken as string)
    if (launch.successorFirst === true) return this.awaitRemoteSuccessor(entry, input)
    // CC-913: written once the predecessor is gone, not at the report: until its own connection
    // drops it may still be kept (`landFailed`), and a stand-down row reads as superseded for good.
    const freed = await this.waitForNameFree(subject.name)
    if (entry.landFailed === true) return void this.pending.delete(subject.agentId)
    if (!freed) return this.nameHeld(entry, input)
    this.core.append({ kind: 'agent_stood_down', actor: subject.name, ref: subject.agentId })
    this.core.append({
      kind: 'agent_retired',
      actor: 'agent-chat',
      target: subject.name,
      ref: subject.agentId,
      body: 'superseded by teleport',
    })
    this.pending.delete(subject.agentId)
    this.completed(entry, { remote: true })
  }

  /**
   * CC-1720: the predecessor's connection outlived the name wait, so it is still running and its
   * successor never attached. Retiring it here lost an agent; it keeps its seat as on `landFailed`,
   * and the closed landing refuses the helper's late report.
   */
  private nameHeld(entry: Pending, input: RelaunchInput): void {
    this.closeLanding(entry.descendantId)
    const waited = NAME_FREE_TIMEOUT_MS / 1000
    this.keepPredecessor(
      entry,
      input,
      `its connection was still open ${waited}s after the successor was armed`,
    )
  }

  /**
   * Every launch path's one success point. TP-1600 e: a seat's generation closes here and not at
   * render, so a teleport that keeps its predecessor live leaves the seat log as it was.
   */
  private completed(entry: Pending, detail: Record<string, unknown> = {}): void {
    const { subject, descendantId, seatRenderedAt } = entry
    if (seatRenderedAt !== undefined)
      this.closeSeatGeneration(this.seatTeleport.autonomyRoot, subject.name, descendantId, seatRenderedAt)
    logEvent('teleport_completed', { name: subject.name, from: subject.agentId, to: descendantId, ...detail })
  }

  /**
   * CC-951: a new surface on the caller's host opens while the predecessor runs. The caller asks
   * for its next plan once its launch is accepted, and is told to end itself only on the attach.
   */
  private async awaitRemoteSuccessor(entry: Pending, input: RelaunchInput): Promise<void> {
    const arrival = this.awaitArrival(entry.descendantId)
    this.openLandWindow(entry)
    const failure = await arrival
    if (failure === undefined) return this.endPredecessor(entry)
    this.keepPredecessor(entry, input, failure)
  }

  private awaitReport(remote: RemoteWait, launch: RemoteLaunch): Promise<LaunchOutcome> {
    return new Promise(resolve => {
      const timer = setTimeout(() => {
        delete remote.report
        resolve({
          ok: false,
          reason: `its host did not report a launch within ${REMOTE_LAUNCH_TIMEOUT_MS / 1000}s`,
        })
      }, REMOTE_LAUNCH_TIMEOUT_MS)
      timer.unref?.()
      remote.report = report => {
        clearTimeout(timer)
        delete remote.report
        // CC-951: re-armed before the report is acknowledged, so the caller's next wait finds the `endSelf` plan.
        if (report.ok && launch.successorFirst === true) rearm(remote)
        resolve(report)
      }
      remote.answer({ ok: true, launch })
    })
  }

  /** Fail closed: the predecessor was never signalled, so it is told it is still live and may try again. */
  private remoteFailed(entry: Pending, input: RelaunchInput | undefined, reason: string): void {
    const { subject } = entry
    this.pending.delete(subject.agentId)
    entry.remote?.answer({ ok: false, reason })
    if (input !== undefined) this.host.releaseRemoteRelaunch(input, reason)
    this.tell(
      subject.name,
      `Your teleport did not happen: ${reason}. You are still live, on the old build, and your successor was released.`,
    )
    logEvent('teleport_failed', { name: subject.name, from: subject.agentId, reason, remote: true })
  }

  /**
   * CC-892: the transcript moves once the predecessor has ended, so it holds the last turn, and
   * before the relaunch, so the target has it. A failed move resumes on the old account, where the
   * transcript still is, rather than leaving nobody in the session.
   */
  private movedRelaunch(entry: Pending, move: PendingMove, paneFree: boolean): RelaunchInput {
    const { subject, sessionId } = entry
    const moved = this.accounts.move({ from: move.from, to: move.to, cwd: move.cwd, sessionId })
    const failure = moved.ok ? undefined : moved.error
    if (failure !== undefined) this.noticeMoveFailed(subject.name, failure)
    const note = moveNote(move.from, move.to, move.by, failure)
    const input = this.relaunchFor(entry, paneFree, note, {
      target: moved.ok ? move.to : move.from,
      sessionId,
      ...(moved.ok ? { movedFrom: move.from } : {}),
    })
    // Headless reads the note as its first turn; a resumed pane opens with no prompt at all.
    if (isInteractiveSurface(input.surface))
      this.attachNotes.set(entry.descendantId, { name: subject.name, note })
    return input
  }

  /** CC-892: a predecessor still running would leave one session on two accounts, so nothing moves or relaunches. */
  private moveHeld(entry: Pending, move: PendingMove): void {
    const { name, hostPid } = entry.subject
    const waited = PANE_EXIT_TIMEOUT_MS / 1000
    this.core.append({
      kind: 'notice',
      actor: 'agent-chat',
      target: HUMAN,
      body:
        `${name} was ended for an account move, but its Claude Code (pid ${hostPid}) was still running ` +
        `${waited}s later, so its transcript was not moved and no successor was launched. It stays on ` +
        `${accountLabel(move.from)}; resume it there once that process is gone.`,
    })
    logEvent('account_move_held', { name, pid: hostPid })
  }

  private noticeMoveFailed(name: string, failure: string): void {
    this.core.append({
      kind: 'notice',
      actor: 'agent-chat',
      target: HUMAN,
      body: `${name} ended for an account move, but its transcript did not move (${failure}); it resumes on its old account`,
    })
    logEvent('account_move_failed', { name, reason: failure })
  }

  /**
   * CC-892: every refusal of an account move, read before the handoff row so a refused move ends
   * nothing. The transcript sits on the session's own disk, so it moves only on the broker's host.
   */
  private accountMove(
    req: TeleportRequest,
    route: Destination,
    account: AccountMoveRequest,
  ): PendingMove | { reason: string } {
    const { subject } = req
    const kept = `${subject.name} was not ended.`
    if (onAnotherHost(subject) || route.site !== 'broker' || route.host !== subject.host)
      return { reason: `an account move runs only on the broker's host, and stays there. ${kept}` }
    const to = this.accounts.resolve(account.to)
    if ('error' in to) return { reason: `${to.error}. ${kept}` }
    const from = sessionAccount(this.configDirOf(subject).configDir)
    const cwd = this.host.inheritedIsolation(subject.agentId)?.allocation.cwd ?? subject.cwd
    const sessionId = this.core.agents.get(subject.agentId)?.sessionId ?? ''
    try {
      const check = this.accounts.check({
        from,
        to,
        cwd,
        sessionId,
        ...(account.force === true ? { force: true } : {}),
      })
      if (!check.ok) return { reason: `${check.refusals.join('; ')}. ${kept}` }
    } catch (err) {
      return { reason: `the move to ${account.to} could not be checked: ${(err as Error).message}. ${kept}` }
    }
    return { from, to, by: account.by, cwd }
  }

  /** `paneFree` false keeps the anchor but opens beside it: typing into a pane the predecessor still holds reaches its prompt. */
  private relaunchFor(entry: Pending, paneFree: boolean, brief: string, resume?: ResumeOn): RelaunchInput {
    const { subject } = entry
    const previous = this.core.agents.spawnMeta(subject.agentId)
    const generation = Number.parseInt(previous.generation ?? '1', 10)
    const { configDir, unset } = this.successorDir(entry, resume)
    const accountFrom = resume?.movedFrom?.dir ?? entry.leastUsed?.from
    // CC-951: a remote predecessor's pane is on its own host, so a successor launched here opens fresh.
    const anchor = landsBesidePredecessor(entry) ? subject.anchor : undefined
    const subscriptions = carriedSubscriptions(subject.subscriptions)
    return {
      agentId: entry.descendantId,
      name: subject.name,
      profile: withCarried(entry.profile, entry.carried),
      brief,
      cwd: entry.landedCwd ?? entry.inherited?.allocation.cwd ?? subject.cwd,
      surface: entry.surface,
      preamble: resume === undefined ? TELEPORT_PREAMBLE : ACCOUNT_MOVE_PREAMBLE,
      meta: {
        // Succession is not branching: DEPTH IS INHERITED, NOT INCREMENTED. The
        // obvious implementation reuses the ordinary parent path, and then a
        // long-running agent loses the ability to pick up its own improvements
        // precisely because it has run long enough to need it.
        depth: previous.depth ?? '1',
        role: recordedRole(previous),
        coordinator_depth: previous.coordinator_depth ?? previous.depth ?? '1',
        parent: previous.parent ?? '',
        origin: previous.origin === 'adopted' ? 'adopted' : 'spawned',
        teleport_from: subject.agentId,
        ...(previous.keep_warm === 'true' ? { keep_warm: 'true' } : {}),
        generation: String((Number.isFinite(generation) ? generation : 1) + 1),
        // CC-915: the session-origin reader sees only this row, and the successor keeps the tree and task.
        ...successorProvenance(this.core.agents.get(subject.agentId)),
        // CC-892 d: `account_from` makes the seat file follow the successor's account.
        ...(accountFrom === undefined ? {} : { account_from: accountFrom }),
      },
      ...(resume === undefined ? {} : { resumeSession: resume.sessionId }),
      ...(configDir ? { configDir } : {}),
      ...(unset ? { configDirUnset: true } : {}),
      ...(entry.remoteControl ? { remoteControl: true } : {}),
      ...(entry.carried.channels.length > 0 ? { channels: entry.carried.channels } : {}),
      ...(entry.carried.permissionMode === undefined ? {} : { permissionMode: entry.carried.permissionMode }),
      ...(subject.tags.length > 0 ? { tags: subject.tags } : {}),
      ...(subscriptions.length > 0 ? { subscriptions } : {}),
      ...(anchor === undefined ? {} : { anchor }),
      ...(paneFree ? { reuseAnchor: true } : {}),
      ...(entry.inherited === undefined ? {} : { inherited: entry.inherited }),
      ...(entry.inherited === undefined ? {} : { inheritedFrom: subject.agentId }),
    }
  }

  /** An account move resumes on its target, a `least-used` seat on its pick, every other successor where it was. */
  private successorDir(entry: Pending, resume?: ResumeOn): { configDir: string | undefined; unset: boolean } {
    if (resume !== undefined)
      return { configDir: childConfigDir(resume.target), unset: resume.target.unset === true }
    if (entry.leastUsed !== undefined) {
      const account = launchAccount(entry.leastUsed.dir)
      return { configDir: childConfigDir(account), unset: account.unset === true }
    }
    return this.configDirOf(entry.subject)
  }

  /** CC-894: read at teleport time, so the successor starts wherever usage is lowest then. */
  private leastUsedSuccessor(name: string, configDir: string | undefined): SuccessorAccount | undefined {
    const seatFile = readSeatFile(this.seatTeleport.autonomyRoot, name)
    return successorAccount(seatFile, configDir, this.seatTeleport.leastUsedDir ?? machineLeastUsedDir)
  }

  /**
   * Same rule as `accountOf`, against the row rather than the folded identity:
   * what the predecessor is observably on, then what it was launched on.
   */
  private configDirOf(subject: TeleportSubject): { configDir: string | undefined; unset: boolean } {
    const previous = this.core.agents.spawnMeta(subject.agentId)
    return {
      configDir: subject.configDir ?? previous.config_dir,
      unset: subject.configDir === undefined && previous.config_dir_unset === 'true',
    }
  }

  /**
   * CC-524: the handoff, then what the broker knows that the handoff may have left out.
   * This runs after the predecessor stood down, so a failed read costs the appendix and never the successor.
   */
  private async briefFor(entry: Pending): Promise<string> {
    const own = entry.reason === 'park' ? `${PARK_LINE}\n\n${entry.handoff}` : entry.handoff
    const seat = await this.seatHandoff(entry)
    const handoff = seat === undefined ? own : `${seat}\n\nYour predecessor's handoff:\n\n${own}`
    try {
      const facts = appendixFacts(this.core.agents, this.core.events, {
        name: entry.subject.name,
        since: entry.since,
        sessionId: entry.sessionId,
        restated: entry.restated,
        handoffId: entry.handoffId,
      })
      return `${handoff}\n\n${renderAppendix(facts)}`
    } catch (err) {
      logEvent('teleport_appendix_failed', { name: entry.subject.name, error: (err as Error).message })
      return handoff
    }
  }

  /**
   * CC-863: for a seat, append its `State at teleport N` (or keep the one it wrote this session)
   * and render the handoff that boots from it. Undefined for any other name, and on a failed
   * write, which costs the block and never the successor.
   */
  private async seatHandoff(entry: Pending): Promise<string | undefined> {
    const seat = entry.subject.name
    try {
      const shepherd = once(this.seatTeleport.shepherd)
      const written = await writeTeleportState(
        { ...this.seatTeleport, shepherd },
        {
          seat,
          running: runningSpawnedBy(this.core.agents, seat),
          inboxThrough: entry.inboxThrough,
          sessionStart: entry.since,
        },
      )
      if (written === undefined) return undefined
      const { autonomyRoot: root, now } = this.seatTeleport
      const found = latestTeleportSection(root, seat, now())
      const { after, cursorMissing } = written
      const sections = await composeSeatState(this.stateSources(seat, shepherd), {
        root,
        seat,
        inboxAfter: after,
        ...(cursorMissing === true ? { cursorMissing } : {}),
        sessionStart: new Date(entry.since).toISOString(),
        now: now().getTime(),
      })
      entry.seatRenderedAt = now()
      return renderTeleportHandoff({ root, seat, found, after, cursorMissing, sections })
    } catch (err) {
      logEvent('teleport_seat_state_failed', { name: seat, error: (err as Error).message })
      return undefined
    }
  }

  private stateSources(seat: string, shepherd: SeatTeleportDeps['shepherd']): SeatStateSources {
    if (this.seatTeleport.stateSources !== undefined) return this.seatTeleport.stateSources(seat, shepherd)
    return brokerSeatStateSources(this.seatTeleport.autonomyRoot, seat, {
      roster: () => this.core.agents.roster({ includeRetired: false }),
      events: this.core.events,
      liveClaims: () => this.core.claims.list(),
      shepherd,
    })
  }

  /** TP-1600 e: the rendered block is the successor's now, so the next generation starts from none. */
  private closeSeatGeneration(root: string, seat: string, successor: string, at: Date): void {
    try {
      appendSeatEvent(root, seat, { kind: 'authored', text: '' }, at.toISOString())
      appendSeatEvent(root, seat, { kind: 'teleport', successor }, at.toISOString())
    } catch (err) {
      logEvent('teleport_seat_events_failed', { name: seat, error: (err as Error).message })
    }
  }

  /**
   * Wait for the predecessor's socket to actually go.
   *
   * Registration is what holds a name, and the descendant registers under the
   * predecessor's own name. Racing that would hit the same-agentId takeover path
   * or a flat "held by another session" — so this waits for presence to end
   * rather than assuming a signal is instant. False once it timed out; each
   * caller decides whether a predecessor still connected keeps its seat.
   */
  private async waitForNameFree(name: string): Promise<boolean> {
    const deadline = Date.now() + NAME_FREE_TIMEOUT_MS
    while (Date.now() < deadline) {
      if (this.core.registry.connFor(name) === undefined) return true
      await sleep(NAME_FREE_POLL_MS)
    }
    logEvent('teleport_name_held', { name, waitedMs: NAME_FREE_TIMEOUT_MS })
    return false
  }

  /** CC-402: a command typed while the predecessor still owns the pane is swallowed, so wait for its pid to exit. */
  private async waitForPaneFree(subject: TeleportSubject): Promise<boolean> {
    const pid = subject.hostPid as number
    const deadline = Date.now() + PANE_EXIT_TIMEOUT_MS
    while (pidAlive(pid)) {
      if (Date.now() >= deadline) {
        logEvent('teleport_pane_held', { name: subject.name, pid, waitedMs: PANE_EXIT_TIMEOUT_MS })
        return false
      }
      await sleep(PANE_EXIT_POLL_MS)
    }
    await sleep(PANE_SETTLE_MS)
    return true
  }

  /** Session ids are minted per descendant, never reused: a teleport is not a resume. */
  static newSessionId(): string {
    return randomUUID()
  }

  close(): void {
    for (const entry of this.pending.values()) if (entry.timer) clearTimeout(entry.timer)
    this.pending.clear()
    for (const agentId of [...this.landings.keys()]) this.closeLanding(agentId)
    for (const arrival of this.arrivals.values()) clearTimeout(arrival.timer)
    this.arrivals.clear()
    this.attachNotes.clear()
    this.unwatch()
  }
}
