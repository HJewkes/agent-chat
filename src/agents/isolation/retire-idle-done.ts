import nodeFs from 'node:fs'
import { readFile } from 'node:fs/promises'
import type { GitRunner } from '../../git.js'
import type { AgentIdentity, CursoredMessage } from '../../protocol.js'
import { exitTailOf } from '../exit-report.js'
import { readTurnEnded } from '../idle-print-wake.js'
import type { ParkTarget } from './park.js'
import type { ReportRetireResult } from './retire-at-report.js'
import { adopterBlocker, isPlainWorker, KEEP_WARM, memoizedSkip, workBlocker } from './retire-finished.js'
import { fixRoundBlocker, shepherdSkip, type ShepherdSkipPort } from './shepherd-skip.js'
import { isLive } from './sweep.js'

/**
 * CC-1754 and CC-1755: a plain worker still running after its DONE report is ended, parked and retired,
 * soon after the report when nobody has written since, else once it has done no work for hours. Every
 * check errs towards keeping, and whatever cannot be read is a keep.
 */

/** The `cancelReason` of the ended run, so its exit is not taken for one that needs a report or a resume. */
export const RETIRED_WHEN_DONE = 'ended after its DONE report'
export const IDLE_DONE_EVERY_MS = 60_000
export const DONE_GRACE_MS = 2 * 60_000
/** A refusal that took a transcript, git, `gh` or Shepherd read stands this long, so a kept worker is not re-read every pass. */
export const SLOW_RECHECK_MS = 10 * 60_000
/** One read of the mail since a report; a full read may hide an instruction, so it counts as one. */
export const MAIL_LIMIT = 1000

export interface WhenDone {
  /** `log` runs every check and ends nothing. */
  mode: 'log' | boolean
  idleMs: number
}

export interface DoneReport {
  msgId: string
  text: string
  at: number
}

/** What was written to and by a worker after its report. */
export interface MailSince {
  /** The spawner or the human wrote to it, so only a new report makes it done again. */
  instructed: boolean
  /** Nothing direct went either way, and neither the spawner nor the human broadcast. */
  quiet: boolean
}

type Outcome = { ok: boolean; reason?: string }
type Rule = 'done' | 'idle'

export interface IdleDonePort {
  settings(): WhenDone
  roster(): AgentIdentity[]
  current(agentId: string): AgentIdentity | undefined
  /** The role its spawn row recorded. */
  role(agent: AgentIdentity): string | undefined
  keepWarm(agentId: string): boolean
  remoteHost(agent: AgentIdentity): string | undefined
  /** Why the broker cannot end its process now: not this agent's connection, or a launch, park or teleport under way. */
  busy(agent: AgentIdentity): string | undefined
  /** Its newest `Status:` or `Verdict:` report in this run. */
  lastReport(agent: AgentIdentity): DoneReport | undefined
  mailSince(agent: AgentIdentity, report: DoneReport): MailSince
  /** Open questions, or approvals the human can still answer. */
  waitsOnAnswer(name: string): boolean
  spoolDir(agentId: string): string
  transcript(agent: AgentIdentity): string | undefined
  target(agentId: string): ParkTarget | undefined
  treeHold(tree: string): string | undefined
  skip: ShepherdSkipPort
  git?: GitRunner
  /** Sends SIGTERM in the calling tick; `gone` resolves false when the process outlived the wait. */
  end(agent: AgentIdentity): Outcome & { gone?: Promise<boolean> }
  /** Park and retire the exited agent; `unwanted` is asked again right before the retire. */
  retire(agentId: string, unwanted: () => string | undefined): Promise<ReportRetireResult>
  now(): number
}

export type IdleDoneResult = { agentId: string; name: string } & (
  { action: 'kept' | 'ended'; reason: string } | { action: 'would_retire' | 'retired'; rule: Rule }
)

const DONE_OPENING = /^[\s*_`#>]*status[*_`]*\s*:[\s*_`]*(done|done_with_concerns)(?![\w-])/i

/** Narrower than `isFinishedReport`: a verdict is a reviewer's, and reviewers are never ended here. */
export const isDoneReport = (text: string): boolean => DONE_OPENING.test(text)

export function mailVerdict(
  inbox: readonly CursoredMessage[],
  lastSentId: string | undefined,
  report: DoneReport,
  instructors: readonly string[],
): MailSince {
  const orders = inbox.filter(m => m.provenance !== undefined || instructors.includes(m.from))
  const direct = inbox.some(m => m.broadcast !== true)
  return {
    instructed: orders.some(m => m.broadcast !== true) || inbox.length >= MAIL_LIMIT,
    quiet: !direct && orders.length === 0 && lastSentId === report.msgId,
  }
}

type Row = Record<string, unknown>
const isRow = (v: unknown): v is Row => typeof v === 'object' && v !== null && !Array.isArray(v)

function parseRow(line: string): Row | undefined {
  try {
    const row: unknown = JSON.parse(line)
    return isRow(row) && row.isSidechain !== true ? row : undefined
  } catch {
    return undefined
  }
}

const blocks = (row: Row): Row[] => {
  const content = isRow(row.message) ? row.message.content : undefined
  return Array.isArray(content) ? content.filter(isRow) : []
}

/** A prompt somebody typed at the terminal. Channel pushes are `isMeta`, and a task's own notification names its origin. */
const isTyped = (row: Row): boolean =>
  row.type === 'user' &&
  row.isMeta !== true &&
  row.isCompactSummary !== true &&
  !(isRow(row.origin) && row.origin.kind === 'task-notification') &&
  !blocks(row).some(b => b.type === 'tool_result')

const CHAT_TOOL = /^mcp__.*__chat_\w+$/

const isWork = (row: Row): boolean =>
  row.type === 'assistant' &&
  blocks(row).some(b => b.type === 'tool_use' && !CHAT_TOOL.test(typeof b.name === 'string' ? b.name : ''))

export interface TranscriptFacts {
  typedSince: boolean
  /** NaN when the last working row carries no readable time. */
  lastWorkAt: number | undefined
  pendingBackground: boolean
}

/** Pure: read over the whole transcript, since a background task may have started long before its tail. */
export function transcriptFacts(text: string, reportAt: number): TranscriptFacts {
  const { pendingBackground } = exitTailOf(text)
  const facts: TranscriptFacts = { typedSince: false, lastWorkAt: undefined, pendingBackground }
  for (const line of text.split('\n').reverse()) {
    const row = parseRow(line)
    if (row === undefined) continue
    const at = Date.parse(String(row.timestamp))
    const older = at < reportAt
    if (isTyped(row) && !older) facts.typedSince = true
    if (isWork(row)) facts.lastWorkAt ??= at
    if (older && facts.lastWorkAt !== undefined) break
  }
  return facts
}

/** Only a missing directory is an empty spool; one that cannot be read may hold mail. */
function spooledMail(dir: string): boolean {
  try {
    return nodeFs.readdirSync(dir).some(name => name.endsWith('.json'))
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== 'ENOENT'
  }
}

const sizeOf = (file: string | undefined): number | undefined =>
  file === undefined ? undefined : nodeFs.statSync(file, { throwIfNoEntry: false })?.size

const INSTRUCTED = 'its spawner or the human wrote to it after its report'

/** Every reason to keep it that costs no slow read; asked again in the tick that ends the process. */
function heldBy(port: IdleDonePort, agent: AgentIdentity, mail: MailSince): string | undefined {
  if (!isPlainWorker({ role: a => port.role(a) }, agent)) return 'not a plain spawned worker'
  const remote = port.remoteHost(agent)
  if (remote !== undefined) return `runs on another host (${remote})`
  if (port.keepWarm(agent.agentId)) return KEEP_WARM
  if (mail.instructed) return INSTRUCTED
  const busy = port.busy(agent)
  if (busy) return busy
  if (port.waitsOnAnswer(agent.name)) return 'waiting on a question or an approval'
  if (port.roster().some(a => a.spawnedBy === agent.name && isLive(a.state)))
    return 'an agent it spawned is live'
  if (spooledMail(port.spoolDir(agent.agentId))) return 'unread mail in its spool'
  return readTurnEnded(port.transcript(agent))
    ? undefined
    : 'its turn has not ended, or its transcript is unreadable'
}

interface Candidate {
  agent: AgentIdentity
  report: DoneReport
  rule: Rule
  size: number | undefined
}

type Judged = { due: Candidate } | { kept: string } | undefined

/** Undefined for an agent that is not live and done, or whose time is not up. */
function judge(port: IdleDonePort, agent: AgentIdentity, idleMs: number): Judged {
  if (agent.state !== 'live') return undefined
  const report = port.lastReport(agent)
  if (report === undefined || !isDoneReport(report.text)) return undefined
  const mail = port.mailSince(agent, report)
  const age = port.now() - report.at
  const rule = mail.quiet && age >= DONE_GRACE_MS ? 'done' : age >= idleMs ? 'idle' : undefined
  if (rule === undefined) return undefined
  const held = heldBy(port, agent, mail)
  if (held) return { kept: held }
  return { due: { agent, report, rule, size: sizeOf(port.transcript(agent)) } }
}

async function transcriptBlocker(
  port: IdleDonePort,
  { agent, report, rule }: Candidate,
  idleMs: number,
): Promise<string | undefined> {
  const facts = transcriptFacts(await readFile(port.transcript(agent) ?? '', 'utf8'), report.at)
  if (facts.typedSince) return 'someone typed to it after its report'
  if (facts.pendingBackground) return 'a background task is still pending'
  if (rule === 'done' || facts.lastWorkAt === undefined) return undefined
  return port.now() - facts.lastWorkAt >= idleMs ? undefined : 'worked since its report'
}

async function treeBlocker(port: IdleDonePort, { agent }: Candidate): Promise<string | undefined> {
  const target = port.target(agent.agentId)
  return (
    adopterBlocker(agent, target, port.roster()) ??
    (target && port.treeHold(target.worktree)) ??
    (target && (await workBlocker(target, port.git, port.skip.mergedPrs))) ??
    (await shepherdSkip(port.skip, agent, target)) ??
    (await fixRoundBlocker(port.skip, agent, target))
  )
}

interface Remembered {
  key: string
  until: number
  result: IdleDoneResult
}

/** One broker's sweep. It remembers slow refusals and what it last logged, so a kept worker is one line, not one a minute. */
export class IdleDoneSweep {
  private readonly slow = new Map<string, Remembered>()
  private logged = new Map<string, string>()

  constructor(
    private readonly port: IdleDonePort,
    private readonly log: (result: IdleDoneResult) => void,
  ) {}

  /** Ends at most one worker at a time; one failure never stops the rest. */
  async pass(): Promise<IdleDoneResult[]> {
    const settings = this.port.settings()
    if (settings.mode === false) return []
    const port = { ...this.port, skip: memoizedSkip(this.port.skip) }
    const results: IdleDoneResult[] = []
    for (const agent of port.roster()) {
      const result = await this.consider(port, agent, settings).catch((err: Error) =>
        this.kept(agent, `could not be checked: ${err.message}`),
      )
      if (result !== undefined) results.push(result)
    }
    this.logNew(results)
    return results
  }

  private kept(agent: AgentIdentity, reason: string): IdleDoneResult {
    return { agentId: agent.agentId, name: agent.name, action: 'kept', reason }
  }

  private async consider(
    port: IdleDonePort,
    agent: AgentIdentity,
    { mode, idleMs }: WhenDone,
  ): Promise<IdleDoneResult | undefined> {
    const judged = judge(port, agent, idleMs)
    if (judged === undefined) return undefined
    if ('kept' in judged) return this.kept(agent, judged.kept)
    const { due } = judged
    const key = `${due.report.msgId} ${due.rule} ${mode} ${idleMs}`
    const held = this.slow.get(agent.agentId)
    if (held?.key === key && port.now() < held.until) return held.result
    const result = await this.settle(port, due, { mode, idleMs })
    this.slow.set(agent.agentId, { key, until: port.now() + SLOW_RECHECK_MS, result })
    return result
  }

  private async settle(
    port: IdleDonePort,
    due: Candidate,
    { mode, idleMs }: WhenDone,
  ): Promise<IdleDoneResult> {
    const { agent, report, rule } = due
    const { agentId, name } = agent
    const blocked = await slowBlocker(port, due, idleMs)
    if (blocked) return this.kept(agent, blocked)
    // The reads above awaited, so everything cheap is asked again in the tick that sends the signal.
    const now = port.current(agentId)
    const again = now && judge(port, now, idleMs)
    if (again === undefined) return this.kept(agent, 'no longer done by the end of the checks')
    if ('kept' in again) return this.kept(agent, again.kept)
    if (again.due.report.msgId !== report.msgId || again.due.size !== due.size || again.due.rule !== rule)
      return this.kept(agent, 'changed while it was being checked')
    if (mode !== true) return { agentId, name, action: 'would_retire', rule }
    return this.end(port, again.due)
  }

  private async end(port: IdleDonePort, { agent, report, rule }: Candidate): Promise<IdleDoneResult> {
    const { agentId, name } = agent
    const ended = port.end(agent)
    if (!ended.ok) return this.kept(agent, ended.reason ?? 'its process could not be ended')
    const stopped = (reason: string): IdleDoneResult => ({ agentId, name, action: 'ended', reason })
    if ((await ended.gone) !== true) return stopped('its process or its name outlived the wait')
    const wanted = (): string | undefined => {
      const { instructed, quiet } = port.mailSince(agent, report)
      return instructed || (rule === 'done' && !quiet)
        ? 'a message arrived while it was shutting down'
        : undefined
    }
    const late = wanted()
    if (late) return stopped(late)
    const res = await port.retire(agentId, wanted)
    if (res.action === 'retired') return { agentId, name, action: 'retired', rule }
    return stopped(res.action === 'kept' ? res.reason : 'not retired')
  }

  private logNew(results: IdleDoneResult[]): void {
    const seen = new Map(results.map(r => [r.agentId, JSON.stringify(r)]))
    for (const r of results) if (this.logged.get(r.agentId) !== seen.get(r.agentId)) this.log(r)
    this.logged = seen
    for (const id of this.slow.keys()) if (!seen.has(id)) this.slow.delete(id)
  }
}

const slowBlocker = async (port: IdleDonePort, due: Candidate, idleMs: number): Promise<string | undefined> =>
  (await transcriptBlocker(port, due, idleMs)) ?? (await treeBlocker(port, due))
