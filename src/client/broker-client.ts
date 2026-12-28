import net from 'node:net'
import fs from 'node:fs'
import { spawn } from 'node:child_process'
import {
  encode,
  lineReader,
  type ClientMessage,
  type Correlated,
  type DeliveredMessage,
  type PermissionBehavior,
  type SystemEvent,
  type ReplyType,
  type ServerMessage,
} from '../protocol.js'
import { AGENT_ID_ENV, withoutLaunchIdentity } from '../launch-identity.js'
import { requestFingerprint, type KeyedFrame } from '../protocol-fingerprint.js'
import { defaultLauncherDeps, launchBroker } from './broker-launcher.js'
import { RetryKeys } from './retry-keys.js'
import { timeoutAdvice } from './timeout-advice.js'
import { cliEntry, home, socketPath } from '../paths.js'
import { restartLockHolder } from '../broker/restart-lock.js'
import { readPidFile } from '../broker/lifecycle.js'
import { logEvent } from '../broker/log.js'
import { waitForBroker } from './broker-wait.js'
import { PROTOCOL_TOO_OLD, PROTOCOL_VERSION } from '../protocol-version.js'

const REQUEST_TIMEOUT_MS = 5000

const wait = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))

/**
 * Replies the 5s default is simply wrong for, and why raising it is the right
 * answer rather than a papering-over (CC-95).
 *
 * `spawn_result` answers both `spawn` and `retire`, and each one does real work
 * before it can say anything: a worktree allocation shells out to git, a launch
 * talks to iTerm2 over AppleScript, a retire runs `worktree remove` and now a
 * spawn additionally waits up to `ATTACH_TIMEOUT_MS` for the agent to register.
 * Two calls already returned "broker did not answer spawn_result" for operations
 * that had SUCCEEDED, which is the worst possible failure: the caller believes
 * nothing happened and an agent is running anyway.
 *
 * The alternative — keep 5s and answer immediately with a handle to poll — was
 * rejected because it hands every coordinator the same polling loop to write,
 * and a loop nobody writes is exactly how a spawn goes unnoticed for six hours.
 * A bounded wait that ends in a real answer beats an unbounded one that does not.
 *
 * 60s = the 30s attach window plus the launch work in front of it, with room for
 * a loaded machine. It is a ceiling, not a duration: the ordinary spawn answers
 * in a few seconds and nothing waits for this.
 */
export const REPLY_TIMEOUT_MS: Partial<Record<ReplyType, number>> = {
  spawn_result: 60_000,
  // CC-323: one reply after a retire per finished agent, and a coordinator can hold over a hundred.
  retire_finished_result: 600_000,
  // CC-777: with retired rows the reply is over 6,000 agents and 23 MB, measured at 7.9-9.1s.
  agents_result: 30_000,
  // CC-881: held through the teleport countdown and the successor's brief, both on the broker.
  // CC-951: and through the successor's attach, which the broker waits on for LAND_WINDOW_MS (5 min).
  teleport_plan: 7 * 60_000,
  // CC-951: a move to another machine waits on that machine's launcher probe (10s) before answering.
  teleport_result: 20_000,
  // CC-1059: held until a remote spawn attaches or the broker's attach window (30s) passes.
  spawn_placed_result: 60_000,
  // CC-1343: answered synchronously, so it waits behind a roster build that can itself take 30s.
  inbox_since_result: 15_000,
}

/** Timed-out request ids remembered so their late replies are dropped; bounded against a broker that never answers. */
const MAX_TIMED_OUT_RIDS = 256

/** A broker request that got no reply in time. The message keeps its prefix so `startsWith` checks keep matching. */
export class BrokerTimeoutError extends Error {
  override readonly name = 'BrokerTimeoutError'
  constructor(
    readonly replyType: ReplyType,
    advice?: string,
  ) {
    super(`broker did not answer ${replyType}${advice === undefined ? '' : `: ${advice}`}`)
  }
}

/** CC-1699: one broker.log line per client-side timeout, so the failures can be counted. Never throws. */
function logRequestTimeout(caller: string | undefined, kind: ClientMessage['t'], timeoutMs: number): void {
  try {
    logEvent('client_request_timeout', {
      caller: caller ?? null,
      kind,
      timeoutMs,
      brokerPid: readPidFile(),
    })
  } catch {
    // The timeout error is the signal; a log that cannot be written must not replace it.
  }
}

/** A keyed frame as written, with the fingerprint its key is remembered under (CC-1454). */
interface Keyed {
  frame: KeyedFrame
  fingerprint: string
  nonce: string
}

const isKeyable = (message: ClientMessage): message is KeyedFrame =>
  (message.t === 'send' || message.t === 'resume') && message.nonce === undefined

/** Retries `call` after each delay while it fails on a broker timeout; any other error is thrown at once. */
export async function retryOnBrokerTimeout<T>(
  call: () => Promise<T>,
  delaysMs: readonly number[] = [1000, 3000],
  sleep: (ms: number) => Promise<void> = wait,
): Promise<T> {
  for (const delay of delaysMs) {
    try {
      return await call()
    } catch (err) {
      if (!(err instanceof BrokerTimeoutError)) throw err
    }
    await sleep(delay)
  }
  return call()
}
// Front-loaded to catch a broker already starting, tailed off for a cold one; the sum is the give-up budget.
const RECONNECT_DELAYS_MS = [100, 250, 500, 1000, 2000, 5000]
const RESTART_LOCK_POLL_MS = 250
const RETRY_WINDOW_S = Math.ceil(RECONNECT_DELAYS_MS.reduce((sum, ms) => sum + ms, 0) / 1000)

/**
 * Frames safe to hold across a reconnect and send afterwards (CC-103).
 *
 * Each one states where the session should BE rather than asking for something to
 * happen, so sending it late, or after the reconnect's own registration, lands the
 * same state. `status` is the session's liveness and presence report, the nearest
 * thing this protocol has to a heartbeat. Nothing that delivers content is here:
 * a held `send` that the caller also retried would reach its recipient twice.
 */
const REPLAYABLE: ReadonlySet<ClientMessage['t']> = new Set([
  'register',
  'status',
  'subscribe',
  'unsubscribe',
])
// Bounded so a broker that never returns cannot grow this without limit.
const MAX_HELD_FRAMES = 32

/** CC-1728: every registration states the protocol this build speaks, whichever caller built the frame. */
const withProtocol = (message: ClientMessage): ClientMessage =>
  message.t === 'register' || message.t === 'readopt' ? { ...message, protocol: PROTOCOL_VERSION } : message

const brokerRestartingError = (kind: ClientMessage['t']): Error =>
  new Error(
    `broker restarting: the connection to the agent-chat broker was lost and is being re-established. ` +
      `This ${kind} was NOT sent; retry it within ${RETRY_WINDOW_S} s.`,
  )

/**
 * For a request whose frame was already WRITTEN to the socket before the drop —
 * distinct from `brokerRestartingError`, which is for one that never left the
 * client. The broker may have received and even acted on this one; the only
 * thing lost is the reply, so "not sent" would be a claim this code cannot back up.
 */
const deliveryUnknownError = (): Error =>
  new Error(
    `broker restarting: the connection to the agent-chat broker was lost before its reply arrived. ` +
      `Delivery is unknown — it may already have been received and acted on. Check before retrying; ` +
      `the broker should be reachable again within ${RETRY_WINDOW_S} s.`,
  )

interface Waiter {
  resolve: (msg: ServerMessage) => void
  reject: (err: Error) => void
  readonly rid: number
}

interface HeldFrame {
  message: ClientMessage
  replyType: ReplyType
  resolve: (msg: ServerMessage) => void
  reject: (err: Error) => void
}

/**
 * What gets replayed on reconnect. `agentId` is in here deliberately: a broker
 * restart that replayed only the name would reattach the process as an ordinary
 * session, and the durable agent would go quietly missing from the roster at
 * exactly the moment the roster is meant to be the trustworthy view.
 */
export type Identity = Omit<Extract<ClientMessage, { t: 'register' }>, 't'>

export interface BrokerClientOptions {
  /**
   * Spawn a detached broker when none is reachable. Defaults to true.
   *
   * A launchd-kept mirror must never resurrect a stopped broker (CC-153): the
   * stop is a deliberate state, not a crash, so a `KeepAlive` process reviving
   * it on the next connect attempt would make "stop" mean nothing.
   */
  autoStart?: boolean
  /**
   * BS-48: with `autoStart: false`, a session client whose reconnect after a drop fails keeps
   * waiting for the broker (capped backoff, no limit) and re-registers when it answers, instead
   * of staying offline. A one-shot CLI client leaves it off and fails fast.
   */
  awaitBroker?: boolean
  /** CC-1059: the broker asked the agent `agentId` to end, because it was retired on another host. */
  onEndSelf?: (agentId: string, reason: string) => void
  /** Where `AGENT_CHAT_AGENT_ID` is read for the `hello`; defaults to `process.env`. */
  env?: NodeJS.ProcessEnv
}

/**
 * A session's connection to the broker. Reconnects on drop and replays its
 * registration, so a broker restart doesn't strand the session.
 */
export class BrokerClient {
  private socket: net.Socket | null = null
  private identity: Identity | null = null
  private closed = false
  /** The in-flight connect attempt, if any, so a second caller joins it instead of starting its own ladder. */
  private connecting: Promise<void> | null = null
  /** Guards against concurrent CC-83 recoveries racing for the same name. */
  private reregistering = false
  /** CC-1728: the broker's refusal of this build, kept until a registration succeeds. */
  private skew: string | undefined
  /** True between a drop and the reconnect's outcome: the gap frames are held or refused in. */
  private reconnecting = false
  private held: HeldFrame[] = []
  /** Per reply type, in send order; the order is only the fallback for a broker that echoes no request id. */
  private readonly waiters = new Map<ReplyType, Waiter[]>()
  private nextRid = 1
  /** Ids of requests that timed out, whose replies may still arrive and must answer nothing. */
  private readonly timedOut = new Set<number>()
  private readonly retryKeys = new RetryKeys()

  /**
   * `onFatal` fires when the broker says stop rather than retry. The only sender
   * today is a resume takeover, and the caller is expected to end the process:
   * this connection's identity now belongs to a successor, so reconnecting would
   * start a fight over it rather than recover from anything.
   */
  constructor(
    private readonly onDeliver: (message: DeliveredMessage) => void,
    private readonly onFatal?: (reason: string) => void,
    private readonly onSystemEvents?: (events: SystemEvent[]) => void,
    private readonly onPermissionVerdict?: (requestId: string, behavior: PermissionBehavior) => void,
    /** Fires once per lost connection, before any reconnect; for a caller whose state died with it (CC-144). */
    private readonly onDropped?: () => void,
    private readonly options: BrokerClientOptions = {},
  ) {}

  private handle(msg: ServerMessage): void {
    if (msg.t === 'deliver') return this.onDeliver(msg.message)
    if (msg.t === 'system_events') return this.onSystemEvents?.(msg.events)
    // A push with no waiter, like the two above: nothing on this side asked for
    // it, and the CLI leaves the callback unset so it can never be its target.
    if (msg.t === 'permission_verdict') return this.onPermissionVerdict?.(msg.requestId, msg.behavior)
    if (msg.t === 'end_self') return this.options.onEndSelf?.(msg.agentId, msg.reason)
    if (msg.t === 'error') {
      if (msg.code === 'not_registered') return void this.reregister()
      if (!msg.fatal) return
      // Set before destroying, so the close handler sees a deliberate shutdown
      // and does not climb the reconnect ladder.
      this.closed = true
      this.socket?.destroy()
      this.socket = null
      // The broker answered here, so unlike onDrop's failure this one is known.
      this.failAllWaiters(new Error(msg.reason))
      this.onFatal?.(msg.reason)
      return
    }
    this.settle(msg)
  }

  /**
   * By request id when the reply echoes one (CC-1343), so a late reply to a
   * timed-out request is dropped instead of answering the next one. A broker that
   * predates the echo sends none, and those replies keep the old FIFO match.
   */
  private settle({ rid, ...msg }: ServerMessage & Correlated): void {
    if (rid !== undefined && this.timedOut.delete(rid)) return
    const queue = this.waiters.get(msg.t as ReplyType) ?? []
    const byId = rid === undefined ? -1 : queue.findIndex(waiter => waiter.rid === rid)
    const [waiter] = queue.splice(Math.max(byId, 0), 1)
    waiter?.resolve(msg as ServerMessage)
  }

  private forgetTimedOut(rid: number): void {
    this.timedOut.add(rid)
    const oldest = this.timedOut.values().next().value
    if (this.timedOut.size > MAX_TIMED_OUT_RIDS && oldest !== undefined) this.timedOut.delete(oldest)
  }

  private attach(socket: net.Socket): void {
    this.socket = socket
    this.sayHello(socket)
    socket.on(
      'data',
      lineReader<ServerMessage & Correlated>(
        msg => this.handle(msg),
        () => undefined,
      ),
    )
    socket.on('close', () => void this.onDrop())
    socket.on('error', () => void this.onDrop())
  }

  /** CC-1138: before any other frame, so the broker knows an agent's process from the human's. */
  private sayHello(socket: net.Socket): void {
    const agentId = (this.options.env ?? process.env)[AGENT_ID_ENV]?.trim()
    if (agentId) socket.write(encode({ t: 'hello', agentId }))
  }

  /**
   * Replay the registration onto a connection the broker no longer knows (CC-83).
   *
   * `onDrop` covers the case where the socket closed and we saw it. This covers
   * the case where it did not: the broker dropped the registration, the socket
   * stayed up, and nothing on this side had any reason to suspect it. The identity
   * is already the thing `onDrop` replays, so recovery is the same act on a
   * different trigger.
   *
   * NO IDENTITY, NO ACTION — and that is what keeps the human's CLI out of this.
   * A CLI connection never registers, so it never has one to replay; it reaches
   * the broker over this same socket and would otherwise react to a hint meant for
   * sessions.
   *
   * Deliberately does NOT retry the frame that provoked the hint. That call fails
   * as it always has; what changes is that the session is addressable again by the
   * next one, rather than staying invisible until it restarts. Retrying would mean
   * buffering frames and re-driving the waiter queue, and a replayed `send` risks
   * delivering twice.
   */
  private async reregister(): Promise<void> {
    // One at a time: a burst of refused frames would otherwise each start their
    // own registration, and they would race each other for the same name.
    if (this.identity === null || this.reregistering || this.closed) return
    this.reregistering = true
    try {
      await this.request({ t: 'register', ...this.identity }, 'register_result')
    } catch {
      // The next refused frame hints again; a failed recovery must not be louder
      // than the condition it recovers from.
    } finally {
      this.reregistering = false
    }
  }

  /** The registration a reconnect replays; undefined when this client never registered. */
  heldRegistration(): Readonly<Identity> | undefined {
    return this.identity ?? undefined
  }

  /** CC-1765: replay this from now on. For a `readopt`, whose frame does not carry what it restored. */
  holdRegistration(identity: Identity): void {
    this.identity = identity
  }

  /**
   * CC-1773: give up the registration and stay connected without one. The broker has no frame for
   * that, and detaches a session only when its connection closes, so this connects anew.
   */
  async leave(): Promise<void> {
    this.identity = null
    const { socket } = this
    if (socket === null) return
    const closed = new Promise(resolve => socket.once('close', resolve))
    socket.destroy()
    await closed
    // `onDrop` ran first on that close and is reconnecting; this joins it.
    await this.connect()
  }

  /** CC-1719: the held registration sent again on demand; undefined when this client never registered. */
  async replayRegistration(): Promise<Extract<ServerMessage, { t: 'register_result' }> | undefined> {
    if (this.identity === null) return undefined
    const reply = await this.request({ t: 'register', ...this.identity }, 'register_result')
    return reply as Extract<ServerMessage, { t: 'register_result' }>
  }

  private async onDrop(): Promise<void> {
    if (this.closed || this.socket === null) return
    this.socket = null
    this.failAllWaiters(deliveryUnknownError())
    this.onDropped?.()
    if (this.closed) return
    if (await this.reconnect()) await this.replayHeld()
    else if (this.options.awaitBroker && !this.closed) await this.awaitReturn()
  }

  /** BS-48: the forward to a remote broker went down mid-session; wait it out rather than drop off the bus. */
  private async awaitReturn(): Promise<void> {
    logEvent('broker_wait', {
      pid: process.pid,
      socket: socketPath(),
      reason: 'connection lost, autostart off',
    })
    if (!(await this.waitUntilReachable())) return
    logEvent('broker_wait_ended', { pid: process.pid })
    await this.replayHeld()
  }

  /**
   * BS-48: one connect attempt per backoff step, without limit, until the broker answers (true) or
   * this client is closed (false). Never starts a broker. A caller arriving while connected returns at once.
   */
  waitUntilReachable(): Promise<boolean> {
    return waitForBroker({
      reach: async () => this.socket !== null || (await this.attachUnlessClosed()),
      pause: wait,
      stopped: () => this.closed,
    })
  }

  private async attachUnlessClosed(): Promise<boolean> {
    try {
      const socket = await this.tryConnect()
      if (this.closed || this.socket !== null) {
        socket.destroy()
        return this.socket !== null
      }
      this.attach(socket)
      return true
    } catch {
      return false
    }
  }

  private async reconnect(): Promise<boolean> {
    this.reconnecting = true
    try {
      await this.connect()
    } catch (err) {
      this.rejectHeld(err as Error)
      return false
    } finally {
      this.reconnecting = false
    }
    if (!this.closed) return true
    // Closed mid-ladder: the socket that just attached belongs to nobody.
    this.socket?.destroy()
    return false
  }

  /**
   * Registration first, so the held frames land on a connection the broker knows.
   * A held `register` is answered by that same registration rather than sent again:
   * `request` already made it the identity being replayed.
   */
  private async replayHeld(): Promise<void> {
    const registration = this.identity
      ? this.request({ t: 'register', ...this.identity }, 'register_result')
      : undefined
    const reply = await registration?.catch((err: Error) => err)
    for (const frame of this.held.splice(0)) {
      if (frame.message.t !== 'register')
        this.request(frame.message, frame.replyType).then(frame.resolve, frame.reject)
      else if (reply instanceof Error || reply === undefined)
        frame.reject(reply ?? new Error('no identity to register'))
      else frame.resolve(reply)
    }
  }

  private hold(message: ClientMessage, replyType: ReplyType): Promise<ServerMessage> {
    if (!REPLAYABLE.has(message.t) || this.held.length >= MAX_HELD_FRAMES) {
      return Promise.reject(brokerRestartingError(message.t))
    }
    return new Promise((resolve, reject) => this.held.push({ message, replyType, resolve, reject }))
  }

  private rejectHeld(err: Error): void {
    for (const frame of this.held.splice(0)) frame.reject(err)
  }

  private failAllWaiters(err: Error): void {
    for (const queue of this.waiters.values()) {
      while (queue.length > 0) queue.shift()?.reject(err)
    }
  }

  private tryConnect(): Promise<net.Socket> {
    return new Promise((resolve, reject) => {
      const socket = net.connect(socketPath())
      socket.once('connect', () => resolve(socket))
      socket.once('error', reject)
    })
  }

  /** Starts a broker outside this session's process tree: through the user unit, else forked detached. */
  private spawnBroker(): void {
    fs.mkdirSync(home(), { recursive: true })
    const spawnDirect = (): void =>
      spawn(process.execPath, [cliEntry(), 'broker'], {
        detached: true,
        stdio: 'ignore',
        cwd: home(),
        env: withoutLaunchIdentity(process.env),
      }).unref()
    void launchBroker(defaultLauncherDeps(spawnDirect))
  }

  /**
   * A caller retrying its way back onto the bus cannot see whether a drop
   * already reconnected underneath it, or is already climbing the ladder for
   * it — `onDrop`'s reconnect and an external caller like `retryRegistration`
   * can both call this while the socket is still null. Attaching a second
   * socket would strand the first one, which is the one holding this
   * session's registration, so a caller that arrives mid-ladder joins the
   * attempt already running instead of starting a second one alongside it.
   */
  async connect(): Promise<void> {
    if (this.socket !== null) return
    if (this.connecting) return this.connecting
    this.connecting = this.climbLadder()
    try {
      await this.connecting
    } finally {
      this.connecting = null
    }
  }

  private async climbLadder(): Promise<void> {
    if (await this.tryAttach()) return
    if (this.options.autoStart !== false) {
      if (await this.awaitRestart()) return
      this.spawnBroker()
    }
    for (const delay of RECONNECT_DELAYS_MS) {
      await wait(delay)
      if (this.closed) throw new Error('broker client closed')
      if (await this.tryAttach()) return
    }
    throw new Error('could not reach or start the agent-chat broker')
  }

  /**
   * TP-4347: never spawn while a `service restart` holds the lock. The broker would refuse to
   * bind anyway; waiting saves the doomed spawn and keeps the ladder from giving up before the
   * restart's own broker is up. The lock is capped, so this wait is too.
   */
  private async awaitRestart(): Promise<boolean> {
    if (restartLockHolder() === undefined) return false
    while (restartLockHolder() !== undefined) {
      await wait(RESTART_LOCK_POLL_MS)
      if (this.closed) throw new Error('broker client closed')
      if (await this.tryAttach()) return true
    }
    return this.tryAttach()
  }

  private async tryAttach(): Promise<boolean> {
    try {
      this.attach(await this.tryConnect())
      return true
    } catch {
      return false
    }
  }

  /** BS-48: a client that may not autostart says why it is offline, and that it is waiting rather than broken. */
  private notConnectedError(): Error {
    if (this.options.autoStart !== false) return new Error('not connected to the broker')
    return new Error(
      `not connected to the broker: none is listening at ${socketPath()}, and autostart is off ` +
        '(AGENT_CHAT_NO_AUTOSTART=1 or config remoteBroker), so this client will not start one',
    )
  }

  /** Fire-and-forget: for messages the broker does not answer. */
  async send(message: ClientMessage): Promise<void> {
    if (this.reconnecting) throw brokerRestartingError(message.t)
    this.socket?.write(encode(message))
  }

  request(message: ClientMessage, replyType: ReplyType): Promise<ServerMessage> {
    if (message.t === 'register') {
      const { t: _kind, ...identity } = message
      this.identity = identity
    }
    if (this.reconnecting) return this.hold(message, replyType)
    return new Promise((resolve, reject) => {
      const socket = this.socket
      if (!socket) return reject(this.notConnectedError())

      const keyed = this.stampKey(message)
      const sentAt = Date.now()
      const queue = this.waiters.get(replyType) ?? []
      const rid = this.nextRid++
      // Cleared on reply, otherwise a resolved request would hold the event
      // loop open for the full timeout and delay short-lived CLI commands.
      const timeoutMs = REPLY_TIMEOUT_MS[replyType] ?? REQUEST_TIMEOUT_MS
      const timer = setTimeout(() => {
        const index = queue.indexOf(waiter)
        if (index === -1) return
        queue.splice(index, 1)
        this.forgetTimedOut(rid)
        logRequestTimeout(this.identity?.name, message.t, timeoutMs)
        reject(this.timeoutError(replyType, keyed, sentAt))
      }, timeoutMs)

      const waiter: Waiter = {
        rid,
        resolve: msg => {
          clearTimeout(timer)
          if (keyed) this.retryKeys.settled(keyed.fingerprint)
          this.noteRegistration(msg)
          resolve(msg)
        },
        reject: err => {
          clearTimeout(timer)
          reject(err)
        },
      }
      queue.push(waiter)
      this.waiters.set(replyType, queue)
      socket.write(encode({ ...withProtocol(keyed?.frame ?? message), rid }))
    })
  }

  /**
   * CC-1728: why the broker will not serve this build, or undefined. Logged once and
   * stderr'd when it arrives, since a session that cannot register is a server fault.
   */
  protocolSkew(): string | undefined {
    return this.skew
  }

  private noteRegistration(msg: ServerMessage): void {
    if (msg.t !== 'register_result') return
    if (msg.ok) this.skew = undefined
    if (msg.code !== PROTOCOL_TOO_OLD || msg.reason === undefined || msg.reason === this.skew) return
    this.skew = msg.reason
    logEvent('protocol_skew', { pid: process.pid, reason: msg.reason })
    process.stderr.write(`agent-chat: ${msg.reason}\n`)
  }

  /** CC-1454: a `send` or `resume` the caller left unkeyed gets a key, reused if an identical one timed out. */
  private stampKey(message: ClientMessage): Keyed | undefined {
    if (!isKeyable(message)) return undefined
    const fingerprint = requestFingerprint(message)
    const nonce = this.retryKeys.keyFor(fingerprint)
    return { frame: { ...message, nonce }, fingerprint, nonce }
  }

  private timeoutError(replyType: ReplyType, keyed: Keyed | undefined, sentAt: number): BrokerTimeoutError {
    if (keyed === undefined) return new BrokerTimeoutError(replyType)
    this.retryKeys.rememberTimedOut(keyed.fingerprint, keyed.nonce)
    return new BrokerTimeoutError(
      replyType,
      timeoutAdvice(keyed.frame, keyed.nonce, sentAt, this.identity?.name),
    )
  }

  close(): void {
    this.closed = true
    this.socket?.destroy()
    const err = new Error('broker client closed')
    this.rejectHeld(err)
    // onDrop returns early once closed, so a waiter still queued would only fail at its reply timeout.
    this.failAllWaiters(err)
  }
}
