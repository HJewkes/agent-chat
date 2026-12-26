import { existsSync } from 'node:fs'
import type { AgentEventRow } from '../../broker/event-store.js'
import { runGit, type GitRunner } from '../../git.js'
import type { AgentIdentity, RetirePlanEntry, RetireResult } from '../../protocol.js'
import { canonicalPath, isAtOrUnder, memoizedPaths, type PathResolver } from '../spawn-cwd.js'
import { isReviewerSpawn, isReviewerTreeName } from '../reviewer-tree.js'
import { homeRefusal, isHomeRepo } from './home-repo.js'
import { mergedPrHoldsBranch, type MergedPrReader } from './merged-pr.js'
import {
  familyPrHold,
  heldBranches,
  memoizeOpenPr,
  openPrHold,
  reviewedAgentName,
  runBranches,
} from './open-pr-hold.js'
import { originBranchHolding } from './origin-holds.js'
import { allocationLookup, type AllocationLookup, type ParkTarget } from './park.js'
import { shepherdSkip, withoutPrHost, type ShepherdRun, type ShepherdSkipPort } from './shepherd-skip.js'
import { isLive } from './sweep.js'

/**
 * CC-323: the skip rules for `agent retire --finished`. Every rule errs towards
 * skipping: a wrong skip costs a line of output, a wrong retire can lose work.
 * The retire itself still goes through `Supervisor.retire`, so its refusals apply too.
 * CC-1325: it also keeps implementers, Shepherd-registered ones included, and reviewers while their PR is open.
 */

export interface RetireScope {
  spawner?: string
  prefix?: string
  /**
   * CC-1465: exited over STALE_AFTER_MS ago with no worktree left on disk, machine-wide unless the
   * other fields narrow it; at most STALE_RETIRE_CAP retires a call. The age and cap are the broker's.
   */
  stale?: boolean
}

export const STALE_AFTER_MS = 24 * 60 * 60 * 1000

/** One call's retires: each starts a whole-transcript spend read that nothing waits for, so a bigger burst overlaps them. */
export const STALE_RETIRE_CAP = 20

/** CC-408: who holds a name's live connection, relative to one row. */
export type NamePresence = 'self' | 'other' | 'none'

/** What the bulk form reads from, and retires through, the supervisor. */
export interface FinishedRetirePort {
  roster(): AgentIdentity[]
  events(): readonly AgentEventRow[]
  /** This broker still watches the agent's process. */
  tracked(agentId: string): boolean
  parking(agentId: string): boolean
  current(agentId: string): AgentIdentity | undefined
  /** CC-408: liveness from the connected process, since a registry row can say `exited` while it runs. */
  presence(agent: AgentIdentity): NamePresence
  /** CC-1138: why the caller may not retire this agent, keyed on its spawn row's parent id; undefined when it may. */
  ownership?(agent: AgentIdentity): string | undefined
  /** CC-1758: the role its spawn row recorded, never one resolved from today's profiles. */
  role?(agent: AgentIdentity): string | undefined
  /** CC-1754: spawned with `keep_warm`, so only a retire by name takes it. */
  keepWarm?(agentId: string): boolean
  /** CC-408: by id, so a stale row never resolves to the newest holder of its name. */
  retire(agentId: string, release?: { keepBranch: boolean }): Promise<{ ok: boolean; reason?: string }>
  git?: GitRunner
  /** CC-904: the open-PR and Shepherd reads; the broker always passes them. */
  skip?: ShepherdSkipPort
  /** Epoch ms the stale scope measures exit age against; defaults to the wall clock. */
  now?: () => number
}

export interface FinishedRetireOutcome {
  ok: boolean
  reason?: string
  plan: RetirePlanEntry[]
  results: RetireResult[]
}

export const SCOPE_REQUIRED =
  'name --spawner or --prefix; --finished alone would sweep every agent on the machine'

/** What one planning pass reads once and shares across its agents. */
interface PassReads {
  roster: readonly AgentIdentity[]
  allocated: AllocationLookup
  resolve: PathResolver
}

interface Planned {
  agentId: string
  entry: RetirePlanEntry
  /** Set when the tree was already gone at the plan, so the retire keeps the branch and rechecks its commits. */
  parked?: ParkTarget
}

export const KEEP_WARM = 'spawned with keep_warm; retire it by name'

const WORKER_PROFILE_TOKENS = new Set(['implementer', 'researcher', 'planner', 'explorer'])

/**
 * CC-1758: who the wider rules apply to. An allowlist, so a reviewer, a coordinator or a row that does
 * not say what it is keeps every rule it had before.
 */
export function isPlainWorker(port: Pick<FinishedRetirePort, 'role'>, agent: AgentIdentity): boolean {
  const { name, profile, workRole = '' } = agent
  if (agent.origin !== 'spawned' || port.role?.(agent) !== 'worker') return false
  if (isReviewerSpawn(profile, name) || workRole.includes('review')) return false
  if ([name, profile].some(isReviewerTreeName) || reviewedAgentName(name) !== undefined) return false
  return profile
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .some(token => WORKER_PROFILE_TOKENS.has(token))
}

/** Plan every in-scope agent, then retire the planned ones one at a time; one failure never stops the rest. */
export async function retireFinished(
  port: FinishedRetirePort,
  req: RetireScope & { dryRun?: boolean; caller?: string },
): Promise<FinishedRetireOutcome> {
  const malformed = malformedRequest(req)
  if (malformed) return { ok: false, reason: malformed, plan: [], results: [] }
  if (!hasScope(req)) return { ok: false, reason: SCOPE_REQUIRED, plan: [], results: [] }
  const planned = await planFinished(port, req)
  const plan = planned.map(p => p.entry)
  if (req.dryRun === true) return { ok: true, plan, results: [] }
  const results: RetireResult[] = []
  for (const item of planned) if (item.entry.action === 'retire') results.push(await retireOne(port, item))
  return { ok: results.every(r => r.ok), plan, results }
}

/** The frame arrives from any socket client, so its field types are unchecked until here. */
function malformedRequest(req: RetireScope & { dryRun?: unknown }): string | undefined {
  const field = (value: unknown, type: string): boolean => value === undefined || typeof value === type
  if (!field(req.spawner, 'string')) return 'spawner must be a string'
  if (!field(req.prefix, 'string')) return 'prefix must be a string'
  if (!field(req.dryRun, 'boolean')) return 'dryRun must be a boolean'
  if (!field(req.stale, 'boolean')) return 'stale must be a boolean'
  return undefined
}

const hasScope = (scope: RetireScope): boolean =>
  scope.stale === true || Boolean(scope.spawner?.trim()) || Boolean(scope.prefix?.trim())

/** The stale scope stops planning at the cap, so the rest wait for the next call rather than a longer one. */
async function planFinished(
  port: FinishedRetirePort,
  scope: RetireScope & { caller?: string },
): Promise<Planned[]> {
  const roster = port.roster()
  const events = port.events()
  const reads: PassReads = { roster, allocated: allocationLookup(() => events), resolve: memoizedPaths() }
  const planPort = port.skip ? { ...port, skip: memoizedSkip(port.skip) } : port
  const callers = new Set([scope.caller, scope.spawner].filter((n): n is string => Boolean(n?.trim())))
  const nowMs = (port.now ?? Date.now)()
  const cap = scope.stale === true ? STALE_RETIRE_CAP : Number.POSITIVE_INFINITY
  const planned: Planned[] = []
  let retires = 0
  for (const agent of roster.filter(a => inScope(a, scope) && (!scope.stale || staleExit(a, nowMs)))) {
    if (retires >= cap) break
    const reason = callers.has(agent.name)
      ? `${agent.name} is the caller itself, not an agent it spawned`
      : (port.ownership?.(agent) ?? (await finishedBlocker(planPort, agent, reads, scope.stale === true)))
    const base: Omit<RetirePlanEntry, 'action'> = { name: agent.name, ...duplicateOf(agent, roster) }
    const entry: RetirePlanEntry =
      reason === undefined ? { ...base, action: 'retire' } : { ...base, action: 'skip', reason }
    if (reason === undefined) retires++
    const parked = parkedTarget(planPort, agent, reads.allocated(agent.agentId))
    planned.push({ agentId: agent.agentId, entry, ...(parked && { parked }) })
  }
  return planned
}

const parkedTarget = (
  port: FinishedRetirePort,
  agent: AgentIdentity,
  target: ParkTarget | undefined,
): ParkTarget | undefined =>
  target && !target.assigned && !existsSync(target.worktree) && isPlainWorker(port, agent)
    ? target
    : undefined

/** Only `exited`: a detached agent may be resumed in place, and a row with no exit time has no age. */
const staleExit = (agent: AgentIdentity, nowMs: number): boolean =>
  agent.state === 'exited' && agent.exitedAt !== undefined && nowMs - agent.exitedAt >= STALE_AFTER_MS

/** One Shepherd read for the whole plan, and one `gh` read per repo and branch, shared by the CC-904 and CC-1325 rules. */
export function memoizedSkip(skip: ShepherdSkipPort): ShepherdSkipPort {
  let runs: Promise<ShepherdRun[]> | undefined
  return {
    // CC-1491: each read spawns `shepherd status`; one per candidate crashed its server on a large drain.
    activeRuns: () => (runs ??= skip.activeRuns()),
    hasOpenPr: memoizeOpenPr((root, b) => skip.hasOpenPr(root, b)),
    ...(skip.openPrBranches === undefined ? {} : { openPrBranches: memoizeBranches(skip.openPrBranches) }),
    ...(skip.mergedPrs === undefined ? {} : { mergedPrs: skip.mergedPrs }),
  }
}

function memoizeBranches(
  read: (gitRoot: string) => Promise<string[]>,
): (gitRoot: string) => Promise<string[]> {
  const answers = new Map<string, Promise<string[]>>()
  return root => {
    let answer = answers.get(root)
    if (answer === undefined) answers.set(root, (answer = read(root)))
    return answer
  }
}

/** Teleport successors keep their predecessor's name, so a name alone cannot say which row the plan means. */
function duplicateOf(
  agent: AgentIdentity,
  roster: readonly AgentIdentity[],
): Pick<RetirePlanEntry, 'agentId' | 'duplicate'> {
  const twins = roster.filter(a => a.name === agent.name && a.agentId !== agent.agentId)
  return twins.length === 0 ? {} : { agentId: agent.agentId, duplicate: true }
}

async function finishedBlocker(
  port: FinishedRetirePort,
  agent: AgentIdentity,
  reads: PassReads,
  stale: boolean,
): Promise<string | undefined> {
  const byState = liveBlocker(agent, port.tracked(agent.agentId)) ?? connectedBlocker(port, agent)
  if (byState) return byState
  if (agent.origin !== 'spawned') return 'not spawned by agent-chat; retire it by name'
  if (port.keepWarm?.(agent.agentId)) return KEEP_WARM
  if (port.parking(agent.agentId)) return 'being parked'
  const target = reads.allocated(agent.agentId)
  if (stale && target !== undefined && existsSync(target.worktree))
    return `still holds ${target.worktree}; park it first`
  const byAdopter = adopterBlocker(agent, target, reads.roster, reads.resolve)
  if (byAdopter) return byAdopter
  const plain = isPlainWorker(port, agent)
  const byPr =
    port.skip && (await prBlocker(plain ? withoutPrHost(port.skip) : port.skip, agent, target, reads))
  if (byPr) return byPr
  return target && readWorkBlocker(port, target, plain ? port.skip?.mergedPrs : undefined)
}

const readWorkBlocker = (
  port: FinishedRetirePort,
  target: ParkTarget,
  mergedPrs: MergedPrReader | undefined,
): Promise<string | undefined> =>
  workBlocker(target, port.git, mergedPrs).catch(
    (err: Error) => `could not read ${target.worktree}: ${err.message}`,
  )

const prBlocker = async (
  skip: ShepherdSkipPort,
  agent: AgentIdentity,
  target: ParkTarget | undefined,
  reads: PassReads,
): Promise<string | undefined> =>
  (await shepherdSkip(skip, agent, target)) ?? (await openPrBlocker(skip, agent, target, reads))

async function openPrBlocker(
  skip: ShepherdSkipPort,
  agent: AgentIdentity,
  target: ParkTarget | undefined,
  { roster, allocated }: PassReads,
): Promise<string | undefined> {
  const held = heldBranches(agent, target, roster, allocated)
  const roots = held.map(h => h.gitRoot)
  const runs = await skip.activeRuns().catch(() => [])
  const viaRuns = roots
    .slice(0, 1)
    .flatMap(gitRoot => runBranches(runs, agent).map(branch => ({ gitRoot, branch })))
  return (
    (await openPrHold(skip.hasOpenPr, [...held, ...viaRuns])) ??
    (await familyPrHold(skip.openPrBranches, agent, target, roster, allocated))
  )
}

/** The git checks await, so the agent may have been resumed meanwhile; check again right before retiring. */
async function retireOne(
  port: FinishedRetirePort,
  { agentId, entry: { name }, parked }: Planned,
): Promise<RetireResult> {
  // A branch-keeping release looks at no commits, so the look it would have taken happens here, unmemoized.
  const held = parked && (await readWorkBlocker(port, parked, port.skip?.mergedPrs))
  if (held) return { name, ok: false, reason: held }
  const now = port.current(agentId)
  if (now?.name !== name) return { name, ok: false, reason: 'no longer the agent the plan named' }
  const late = liveBlocker(now, port.tracked(agentId)) ?? connectedBlocker(port, now)
  if (late) return { name, ok: false, reason: `became ${late} after the plan` }
  try {
    const res = await port.retire(agentId, { keepBranch: parked !== undefined })
    return { name, ok: res.ok, ...(res.reason === undefined ? {} : { reason: res.reason }) }
  } catch (err) {
    return { name, ok: false, reason: (err as Error).message }
  }
}

/** A scope with no field would sweep every agent on the machine, so it matches nothing; `stale` narrows by age instead. */
export function inScope(agent: AgentIdentity, scope: RetireScope): boolean {
  if (!hasScope(scope)) return false
  if (scope.spawner !== undefined && agent.spawnedBy !== scope.spawner) return false
  return scope.prefix === undefined || agent.name.startsWith(scope.prefix)
}

/** `tracked` means this broker still watches the agent's process, which a detached agent can have. */
export function liveBlocker(agent: AgentIdentity, tracked: boolean): string | undefined {
  if (isLive(agent.state)) return agent.state
  if (tracked) return `${agent.state}, but its process is still running`
  return undefined
}

export function connectedBlocker(
  port: Pick<FinishedRetirePort, 'presence'>,
  agent: AgentIdentity,
): string | undefined {
  return port.presence(agent) === 'self' ? `${agent.state}, but its process is still connected` : undefined
}

/** Any other identity that is not retired and works in the tree, the test `retire` itself applies (CC-141). */
export function adopterBlocker(
  agent: AgentIdentity,
  target: ParkTarget | undefined,
  roster: readonly AgentIdentity[],
  resolve: PathResolver = canonicalPath,
): string | undefined {
  if (target === undefined || target.assigned) return undefined
  const tree = resolve(target.worktree)
  const tenants = roster
    .filter(a => a.agentId !== agent.agentId && a.cwd !== '' && isAtOrUnder(resolve(a.cwd), tree))
    .map(a => a.name)
  if (tenants.length === 0) return undefined
  return `${tenants.join(', ')} (not retired) still works in its worktree`
}

/**
 * Uncommitted or unpushed work in the agent's tree, or in its branch when the tree is gone. CC-1758: a gone
 * tree's branch also passes when a merged PR holds its tip, as after a squash merge that deleted it on origin.
 */
export async function workBlocker(
  target: ParkTarget,
  git: GitRunner = runGit,
  mergedPrs?: MergedPrReader,
): Promise<string | undefined> {
  if (existsSync(target.worktree))
    return (await uncommitted(target.worktree, git)) ?? (await unpushed(target.worktree, 'HEAD', git))
  if (!existsSync(target.gitRoot)) return `neither ${target.worktree} nor ${target.gitRoot} is on disk`
  const branch = await git(
    ['rev-parse', '--verify', '--quiet', `refs/heads/${target.branch}`],
    target.gitRoot,
  )
  if (branch === null) return undefined
  const held = await unpushed(target.gitRoot, target.branch, git)
  if (held === undefined || mergedPrs === undefined) return held
  return (await mergedPrHoldsBranch(mergedPrs, target.gitRoot, target.branch, git)) ? undefined : held
}

/** `-uall` so `status.showUntrackedFiles=no` cannot hide an untracked file. */
async function uncommitted(tree: string, git: GitRunner): Promise<string | undefined> {
  if (await isHomeRepo(tree, git)) return homeRefusal(tree)
  const status = await git(['status', '--porcelain', '-uall'], tree)
  if (status === null) return `could not read git status in ${tree}`
  return status === '' ? undefined : `uncommitted changes in ${tree}`
}

async function unpushed(dir: string, ref: string, git: GitRunner): Promise<string | undefined> {
  const base = (await upstreamOf(dir, ref, git)) ?? (await defaultBranch(dir, git))
  if (base === undefined) return `${ref} in ${dir} has no upstream and no default branch to compare with`
  const ahead = await git(['rev-list', `${base.ref}..${ref}`], dir)
  if (ahead === null) return `could not compare ${ref} in ${dir} with ${base.ref}`
  const count = ahead.split('\n').filter(Boolean).length
  if (count === 0 || (await originBranchHolding(dir, ref, git)) !== undefined) return undefined
  return `${count} commit(s) in ${dir} are not on ${base.label}`
}

interface Base {
  ref: string
  label: string
}

/** The configured upstream, else `origin/<branch>`: a branch pushed without `-u` is still pushed. */
async function upstreamOf(dir: string, ref: string, git: GitRunner): Promise<Base | undefined> {
  const upstream = await git(['rev-parse', '--abbrev-ref', '--symbolic-full-name', `${ref}@{u}`], dir)
  if (upstream !== null) return { ref: upstream, label: `upstream ${upstream}` }
  const branch = ref === 'HEAD' ? await git(['symbolic-ref', '--quiet', '--short', 'HEAD'], dir) : ref
  if (branch === null) return undefined
  const remote = await git(['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${branch}`], dir)
  return remote === null ? undefined : { ref: `origin/${branch}`, label: `origin/${branch}` }
}

async function defaultBranch(dir: string, git: GitRunner): Promise<Base | undefined> {
  for (const candidate of ['origin/HEAD', 'main', 'master']) {
    if ((await git(['rev-parse', '--verify', '--quiet', `${candidate}^{commit}`], dir)) !== null)
      return { ref: candidate, label: `the default branch ${candidate} (no upstream)` }
  }
  return undefined
}
