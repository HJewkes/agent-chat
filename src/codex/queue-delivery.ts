import { execFile } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { logEvent } from '../broker/log.js'
import { drainInbox, releaseClaims, type Drained } from '../inbox-spool/drain.js'
import { spoolFiles } from '../server/carried-mail.js'
import type { SpoolRecord } from '../server/inbox-spool.js'
import { PEER_HEADER, returnClaims, type ThreadDelivery } from './supervisor.js'

/**
 * CC-1765: delivers the spool of a Codex thread that no `agent-chat codex run` supervises, with
 * `codex queue`. The process holding the thread starts the turn: at once when idle, else when the
 * running turn ends. The text goes in as user-role input under the peer header.
 *
 * Each message has one deliverer. A record claimed here is out of the spool, so neither the hook nor
 * carried mail sees it, and `settle` keeps chat_inbox from repeating its body. What chat_inbox showed
 * first is dropped from the spool, even if its push comes later.
 */

const DEBOUNCE_MS = 500
const TIMEOUT_MS = 10_000
const RETRY_MS = 30_000
const RETRY_MAX_MS = 600_000
/** Linux takes 128 KiB in one argument, and a UTF-16 unit is at most 3 bytes of UTF-8. */
const BUDGET = 40_000
/** Below the budget even when every tag in the text is escaped, so no message can block the spool. */
const TEXT_CAP = 16_000

export interface QueueDeps {
  dir: string
  hostPid: number
  /** The bound thread; undefined until a tool call has named it. */
  threadId: () => string | undefined
  /** Told after each run whether `codex queue` works, so the hook takes over while it does not. */
  onWorking: (working: boolean) => void
  onDelivered: (delivery: ThreadDelivery) => void
  timeoutMs?: number
}

/** The executable the host itself runs. A path that is gone after an update falls back to PATH. */
function codexBinary(hostPid: number): string {
  try {
    const exe = fs.readlinkSync(`/proc/${hostPid}/exe`)
    if (path.basename(exe) === 'codex' && fs.existsSync(exe)) return exe
  } catch {
    // No /proc on macOS.
  }
  return 'codex'
}

/** Codex does not hand MCP children the variables that say where its queue lives. */
export function codexHomeOf(hostPid: number): NodeJS.ProcessEnv {
  try {
    const entries = fs.readFileSync(`/proc/${hostPid}/environ`, 'utf8').split('\0')
    const homes = entries.filter(entry => /^CODEX_(SQLITE_)?HOME=./.test(entry))
    return Object.fromEntries(homes.map(entry => entry.split(/=(.*)/s).slice(0, 2)))
  } catch {
    return {}
  }
}

/** Never `error.message`, which holds the command line and so the peer's text. */
const failureOf = (error: { code?: unknown; signal?: unknown }, stderr: string): Error =>
  new Error(`${String(error.signal ?? error.code)} ${stderr.trim().split('\n').at(-1) ?? ''}`.slice(0, 200))

/**
 * Settles once the command is gone, so a timed-out one cannot queue the message after its claim went
 * back. One that said it queued the message did so, however it ended.
 */
function runQueue(deps: QueueDeps, threadId: string, message: string): Promise<void> {
  const args = ['queue', '--thread', threadId, '--message', message]
  const env = { ...process.env, ...codexHomeOf(deps.hostPid) }
  return new Promise((resolve, reject) => {
    const options = { env, timeout: deps.timeoutMs ?? TIMEOUT_MS }
    execFile(codexBinary(deps.hostPid), args, options, (error, stdout, stderr) => {
      if (error === null || stdout.startsWith('Queued message ')) resolve()
      else reject(failureOf(error, stderr))
    })
  })
}

/** The broker's ids of the messages in one record: a batch of reports holds several. */
const idsOf = ({ msgId, meta }: SpoolRecord): string[] =>
  meta.msg_ids?.split(',') ?? (msgId === undefined ? [] : [msgId])

export class QueueDelivery {
  private timer: NodeJS.Timeout | undefined
  private retry: NodeJS.Timeout | undefined
  private running: Promise<void> | undefined
  private failures = 0
  private inFlight = new Set<string>()
  /** Which thread each message went to. One cut short is left out: chat_inbox has the full text. */
  private readonly handedTo = new Map<string, string>()
  private readonly read = new Set<string>()

  constructor(private readonly deps: QueueDeps) {}

  /** Deliver shortly, so a burst shares one turn and a chat_inbox call already running wins. */
  soon(): void {
    this.timer ??= setTimeout(() => {
      this.timer = undefined
      void this.flush()
    }, DEBOUNCE_MS).unref()
  }

  /** Deliver until the spool is empty or a try fails. A call during a run follows it. */
  flush(): Promise<void> {
    const run = (this.running ?? Promise.resolve())
      .then(() => this.drain())
      // A full or read-only disk must not end the server, which holds the session's tools.
      .catch((error: unknown) => logEvent('codex_queue_failed', { pid: process.pid, reason: String(error) }))
    this.running = run
    return run
  }

  /**
   * chat_inbox is about to show `msgIds`: returns those the queue delivers instead, and takes the rest
   * out of the spool. With `all`, the caller asked for every body.
   */
  settle(msgIds: string[], all = false): Set<string> {
    const threadId = this.deps.threadId()
    const queued = new Set<string>()
    if (threadId !== undefined && !all) {
      const split = this.splitBatchIds(msgIds)
      for (const id of msgIds)
        if (this.inFlight.has(id) || this.handedTo.get(id) === threadId || split.has(id)) queued.add(id)
    }
    for (const id of msgIds) if (!queued.has(id)) this.read.add(id)
    this.dropRead()
    return queued
  }

  /** A waiting batch goes in whole, so one that chat_inbox would show only in part stays the queue's. */
  private splitBatchIds(msgIds: string[]): Set<string> {
    const shown = new Set([...this.read, ...msgIds])
    const batches = spoolFiles(this.deps.dir).map(({ record }) => idsOf(record))
    return new Set(batches.filter(ids => ids.length > 1 && !ids.every(id => shown.has(id))).flat())
  }

  private dropRead(): void {
    for (const { file, record } of spoolFiles(this.deps.dir)) {
      const ids = idsOf(record)
      if (ids.length > 0 && ids.every(id => this.read.has(id))) fs.rmSync(file, { force: true })
    }
  }

  private async drain(): Promise<void> {
    for (;;) {
      const threadId = this.deps.threadId()
      if (threadId === undefined) return
      this.dropRead()
      const drained = drainInbox(this.deps.dir, { budget: BUDGET, textCap: TEXT_CAP })
      if (drained.blocks.length === 0) return
      if (!(await this.send(threadId, drained))) return
    }
  }

  private async send(threadId: string, drained: Drained): Promise<boolean> {
    this.inFlight = new Set(drained.records.flatMap(idsOf))
    try {
      await runQueue(this.deps, threadId, [PEER_HEADER, ...drained.blocks].join('\n\n'))
    } catch (error) {
      this.failed(returnClaims(this.deps.dir, drained.claimed), error as Error)
      return false
    } finally {
      this.inFlight = new Set()
    }
    releaseClaims(drained.claimed)
    this.failures = 0
    clearTimeout(this.retry)
    this.deps.onWorking(true)
    for (const record of drained.records) this.handOver(record, threadId)
    return true
  }

  private handOver(record: SpoolRecord, threadId: string): void {
    const latencyMs = record.at === undefined ? undefined : Date.now() - record.at
    for (const msgId of idsOf(record)) {
      if (record.text.length <= TEXT_CAP) this.handedTo.set(msgId, threadId)
      this.deps.onDelivered({ msgId, threadId, latencyMs, mode: 'queue' })
    }
  }

  /** An idle thread may see no further push or tool call, so a failure also retries by itself. */
  private failed(returned: number, error: Error): void {
    logEvent('codex_queue_failed', { pid: process.pid, returned, reason: error.message })
    this.deps.onWorking(false)
    const delay = Math.min(RETRY_MS * 2 ** this.failures, RETRY_MAX_MS)
    this.failures += 1
    clearTimeout(this.retry)
    this.retry = setTimeout(() => void this.flush(), delay).unref()
  }
}
