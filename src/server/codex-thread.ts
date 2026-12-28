import fs from 'node:fs'
import path from 'node:path'
import { logEvent } from '../broker/log.js'
import type { BrokerClient, Identity } from '../client/broker-client.js'
import { cliEntry, codexThreadDir } from '../paths.js'
import type { ServerMessage } from '../protocol.js'
import { isAlive } from '../suite-slots.js'
import { carrySpooledMail } from './carried-mail.js'
import { codexThreadSessionId, currentCodexThread, hostMarker, setCodexThread } from './host.js'
import { codexInboxSpoolDir, codexThreadSpoolDir } from './inbox-spool.js'

/**
 * CC-1765: one identity and one spool per Codex thread, for a Codex that no `agent-chat codex run`
 * supervises. Such a Codex can serve several threads from one process and starts one agent-chat MCP
 * server for each, so the server's own pid keys the spool. Nothing at startup names the thread; every
 * tool call does, in `_meta.threadId`.
 */

/** Which Codex and thread a spool belongs to, for the inbox hook that only knows those two. */
interface ThreadStamp {
  mcpPid: number
  hostPid: number
  threadId?: string
  /** `codex queue` delivers this spool, so the hook must not announce it. False once a try failed. */
  queued?: boolean
}

const stampPath = (mcpPid: number): string => path.join(codexThreadDir(mcpPid), 'owner.json')

function writeStamp(stamp: ThreadStamp): void {
  try {
    fs.mkdirSync(codexThreadDir(stamp.mcpPid), { recursive: true, mode: 0o700 })
    fs.writeFileSync(stampPath(stamp.mcpPid), JSON.stringify(stamp), { mode: 0o600 })
  } catch {
    // Unstamped, the hook stays quiet for this spool; `chat_inbox` still reads the broker.
  }
}

function readStamp(mcpPid: number): ThreadStamp | undefined {
  try {
    return JSON.parse(fs.readFileSync(stampPath(mcpPid), 'utf8')) as ThreadStamp
  } catch {
    return undefined
  }
}

/** Hand the spool's notices to the queue, or back to the hook while the queue is failing. */
export function setQueued(queued: boolean, mcpPid = process.pid): void {
  const stamp = readStamp(mcpPid)
  if (stamp !== undefined && stamp.queued !== queued) writeStamp({ ...stamp, queued })
}

function threadServerPids(): number[] {
  try {
    return fs
      .readdirSync(path.dirname(codexThreadDir(0)))
      .map(Number)
      .filter(Number.isInteger)
  } catch {
    return []
  }
}

const removeThreadDir = (mcpPid: number): void =>
  fs.rmSync(codexThreadDir(mcpPid), { recursive: true, force: true })

/**
 * Claim this server's dir and remove it at exit. A killed server runs no exit handler, so each start
 * also clears what dead ones left, this pid's own leftover included. The broker keeps the messages.
 */
export function adoptCodexThread(
  hostPid: number,
  proc: Pick<NodeJS.EventEmitter, 'once'> = process,
  mcpPid = process.pid,
): void {
  for (const pid of threadServerPids()) if (pid === mcpPid || !isAlive(pid)) removeThreadDir(pid)
  writeStamp({ mcpPid, hostPid })
  proc.once('exit', () => removeThreadDir(mcpPid))
}

/**
 * The spools a hook of the Codex `hostPid` may announce: its thread's, or the only one there is.
 * With several and no match it names none, since a thread cannot clear what waits for another.
 * It also names none while `codex queue` delivers the spool, since each message arrives by itself.
 * No live thread server means `codex run` or an older build, which spool under the Codex pid.
 */
export function codexSpoolDirs(hostPid: number, threadId: unknown): string[] {
  const servers = threadServerPids()
    .filter(isAlive)
    .map(readStamp)
    .filter(stamp => stamp?.hostPid === hostPid)
    .filter(stamp => stamp !== undefined)
  if (servers.length === 0) return [codexInboxSpoolDir(hostPid)]
  const isOwn = (stamp: ThreadStamp): boolean => stamp.threadId !== undefined && stamp.threadId === threadId
  const own = servers.length === 1 ? servers : servers.filter(isOwn)
  return own.filter(stamp => stamp.queued !== true).map(stamp => codexThreadSpoolDir(stamp.mcpPid))
}

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i

const isUuid = (id: unknown): id is string => typeof id === 'string' && UUID.test(id)

export type CodexCaller = 'main' | 'subagent'

/**
 * Told the raw `_meta.threadId` and `_meta.sessionId` of each tool call. Settles with who called, once a
 * main thread is registered under its id, or a sub-agent's server has left the bus.
 */
export type ThreadBinder = (threadId: unknown, sessionId?: unknown) => Promise<CodexCaller>

/**
 * CC-1773: a sub-agent's session id is its root thread's, while a main thread's, a fork's included, is
 * its own (seen on 0.162.1 and 0.180.0). Without a usable pair the caller counts as a main thread.
 */
const callerOf = (threadId: unknown, sessionId: unknown): CodexCaller =>
  isUuid(threadId) && isUuid(sessionId) && threadId.toLowerCase() !== sessionId.toLowerCase()
    ? 'subagent'
    : 'main'

export interface ThreadBinderDeps {
  broker: Pick<BrokerClient, 'request' | 'heldRegistration' | 'holdRegistration' | 'leave'>
  hostPid: number | undefined
  /** Reclaim the name the log has for this thread; undefined when it has none. */
  readopt: () => Promise<string | undefined>
  onRegistered: (name: string) => void
}

/** Hold what a readopt restored, or the next reconnect would replay the derived name over it. */
async function holdReclaimed({ broker }: ThreadBinderDeps, name: string, base: Identity): Promise<void> {
  const reply = await broker.request({ t: 'list' }, 'list_result').catch(() => undefined)
  const row = (reply as Extract<ServerMessage, { t: 'list_result' }> | undefined)?.sessions.find(
    session => session.name === name,
  )
  const { provisional: _derived, ...rest } = base
  broker.holdRegistration({
    ...rest,
    name,
    workingOn: row?.workingOn ?? base.workingOn,
    ...(row?.provisional === true ? { provisional: true } : {}),
  })
}

const freshRegistration = (hostPid: number | undefined): Identity => ({
  name: '',
  workingOn: '',
  cwd: process.cwd(),
  pid: process.pid,
  ...(hostPid === undefined ? {} : { hostPid }),
  declared: { harness: 'codex' },
  ...hostMarker(),
  build: cliEntry(),
})

async function bind(deps: ThreadBinderDeps, threadId: string): Promise<void> {
  const { broker, hostPid } = deps
  const sessionId = codexThreadSessionId(threadId)
  const held = broker.heldRegistration()
  if (held?.sessionId === sessionId) return
  if (held?.sessionId !== undefined) logEvent('codex_thread_changed', { pid: process.pid, name: held.name })
  setCodexThread(threadId)
  if (hostPid !== undefined) writeStamp({ mcpPid: process.pid, hostPid, threadId, queued: true })

  const reclaimed = held === undefined || held.provisional === true ? await deps.readopt() : undefined
  if (reclaimed !== undefined) {
    // Before any await: what is spooled at this point came in under the name just given up.
    if (reclaimed !== held?.name) carrySpooledMail(codexThreadSpoolDir(process.pid))
    await holdReclaimed(deps, reclaimed, { ...(held ?? freshRegistration(hostPid)), sessionId })
    return deps.onRegistered(reclaimed)
  }
  if (held === undefined) return
  const reply = await broker.request({ t: 'register', ...held, sessionId }, 'register_result')
  if ((reply as Extract<ServerMessage, { t: 'register_result' }>).ok) deps.onRegistered(held.name)
}

/**
 * CC-1773: take back what this server registered at start, before any call could say it serves a
 * sub-agent. A server that also carries a main thread keeps that thread's registration.
 */
async function leaveBus({ broker }: ThreadBinderDeps): Promise<void> {
  const held = broker.heldRegistration()
  if (held === undefined || currentCodexThread() !== undefined) return
  logEvent('codex_subagent_left', { pid: process.pid, name: held.name })
  removeThreadDir(process.pid)
  await broker.leave()
}

/** One bind at a time, so parallel first calls register once. A failed bind never costs the tool call. */
export function codexThreadBinder(deps: ThreadBinderDeps): ThreadBinder {
  let last: Promise<void> = Promise.resolve()
  return async (threadId, sessionId) => {
    const caller = callerOf(threadId, sessionId)
    if (!isUuid(threadId)) return caller
    const settle = caller === 'subagent' ? () => leaveBus(deps) : () => bind(deps, threadId.toLowerCase())
    last = last.then(settle).catch(() => undefined)
    await last
    return caller
  }
}
