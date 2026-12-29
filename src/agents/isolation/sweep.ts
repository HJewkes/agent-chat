import fs from 'node:fs'
import {
  agentWorktreesIn as platformAgentWorktreesIn,
  listWorktreesPorcelain,
  sweepWorktrees as platformSweepWorktrees,
  type HeldWorktree,
  type SweepOwner,
} from '@titan-design/worktree'
import { agentsDir } from '../../paths.js'
import { stoppedAt } from '../identity.js'
import { canonicalPath, isAtOrUnder, type PathResolver } from '../spawn-cwd.js'
import { readRuntimeStateAsync, runtimeStatePath, type RuntimeState } from '../launch-files.js'
import { BRANCH_PREFIX, describeRefusal, inspectForRelease, worktreeStrategy } from './worktree.js'
import type { Allocation } from './index.js'
import type { AgentIdentity } from '../../protocol.js'

/**
 * Find the worktrees agent-chat is holding, and say which ones nobody is using.
 *
 * WHY THIS EXISTS SEPARATELY FROM RELEASE (CC-80). Release is driven by retire,
 * and retire is driven by a person deciding they are done. The leak is the case
 * where nobody ever decides: an agent exits, is never retired, and holds its
 * worktree and its branch indefinitely. `RECLAIM_GRACE_MS` already answers "how
 * long until this is reclaimable" — nothing was ever asking the question.
 *
 * TWO SOURCES, because neither alone is complete:
 *
 * - `runtime.json` per agent, which is exactly the set of allocations agent-chat
 *   believes it still holds: it is written at launch and deleted only by a
 *   SUCCESSFUL retire, so an agent that exited unretired still has one.
 * - `git worktree list` in each repository those point at, which catches what
 *   the first misses — a worktree from before runtime state was persisted, or
 *   one whose retire refused and left the branch behind.
 *
 * OWNERSHIP IS THE BRANCH PREFIX, not the path. `basePath` is configurable, but
 * `agent-chat/<name>` is what `branchFor` writes and nothing else creates. This
 * is what keeps the sweep off Claude Code's OWN agent worktrees, which sit in
 * `.claude/worktrees/agent-*` on ordinary branch names and are usually locked:
 * a different tool's leak, not reachable from here, and pretending otherwise
 * would be worse than ignoring them.
 */

/** Where a worktree sits in the lifecycle, and therefore what may be done to it. */
export type SweepStatus =
  /** Its agent is still running. Nothing to do, and nothing safe to do. */
  | 'held'
  /** Its agent has exited, but inside the window that protects unnoticed work. */
  | 'in-grace'
  /** Uncommitted changes, or commits that exist nowhere else. Needs a person. */
  | 'holds-work'
  /** Nobody is using it and nothing would be lost. `prune` takes these. */
  | 'reclaimable'

export interface SweptWorktree {
  gitRoot: string
  worktree: string
  branch: string
  status: SweepStatus
  /** Absent when the branch exists but no identity in the log claims it. */
  agent?: { agentId: string; name: string; state: string; lastEventAt: number }
  /** One line of why it is in this state, for a human reading the report. */
  detail: string
}

/** Few, because libuv's file threads are shared with everything else the broker reads. */
const STATE_READERS = 2

/**
 * Every agent's runtime state, in directory order. CC-1782: async, because the directory keeps one entry
 * per agent ever spawned (23,682 on 2026-12-28) and a sync scan held the broker's event loop for 7 s.
 */
async function runtimeStates(): Promise<{ agentId: string; state: RuntimeState | undefined }[]> {
  const ids = await fs.promises.readdir(agentsDir()).catch(() => [])
  const found = ids.map(agentId => ({ agentId, state: undefined as RuntimeState | undefined }))
  const queue = found.values()
  const read = async (): Promise<void> => {
    for (const entry of queue) entry.state = await readRuntimeStateAsync(entry.agentId)
  }
  await Promise.all(Array.from({ length: STATE_READERS }, read))
  return found
}

const isWorktreeAllocation = (alloc: Allocation): boolean =>
  alloc.ref?.branch !== undefined && alloc.ref.worktree !== undefined && alloc.ref.gitRoot !== undefined

type HeldAllocations = Map<string, { agentId: string; allocation: Allocation }>

/** What runtime state says is still held, keyed by branch so git can be joined to it. */
export async function heldByRuntimeState(): Promise<HeldAllocations> {
  const held: HeldAllocations = new Map()
  for (const { agentId, state } of await runtimeStates()) {
    if (state === undefined || state.isolation !== 'worktree') continue
    if (!isWorktreeAllocation(state.allocation)) continue
    held.set(state.allocation.ref?.branch as string, { agentId, allocation: state.allocation })
  }
  return held
}

export type GitLister = (gitRoot: string) => Promise<string>

/** Every worktree in `gitRoot` carrying an agent-chat branch, from git itself. */
export async function agentWorktreesIn(
  gitRoot: string,
  list: GitLister,
): Promise<{ worktree: string; branch: string }[]> {
  return platformAgentWorktreesIn(gitRoot, list, BRANCH_PREFIX)
}

/** Live means someone is in it; anything else has stopped and may be reclaimable. */
export const isLive = (state: string): boolean => state === 'live' || state === 'spawning'

/** A live agent whose cwd is the tree or anywhere inside it, whatever its name or branch (CC-277). */
export function occupantOf(
  worktree: string,
  roster: readonly AgentIdentity[],
  resolve: PathResolver = canonicalPath,
): AgentIdentity | undefined {
  const tree = resolve(worktree)
  return roster.find(agent => isLive(agent.state) && agent.cwd && isAtOrUnder(resolve(agent.cwd), tree))
}

export interface SweepOptions {
  /**
   * Repositories to scan beyond the ones runtime state names. The CLI passes
   * the repo it was run in, which is what catches a worktree allocated before
   * runtime state was persisted — nothing on disk points at those.
   */
  roots?: readonly string[]
  list?: GitLister
  now?: () => number
}

export const porcelain: GitLister = listWorktreesPorcelain

/** The owner of a found tree: a live agent standing in it wins over the agent its branch names (CC-277). */
function ownerOf(
  roster: readonly AgentIdentity[],
): (found: { worktree: string; branch: string }) => SweepOwner | undefined {
  const byBranch = new Map(roster.map(agent => [`${BRANCH_PREFIX}${agent.name}`, agent]))
  return ({ worktree, branch }) => {
    const agent = occupantOf(worktree, roster) ?? byBranch.get(branch)
    if (agent === undefined) return undefined
    const exitedAt = stoppedAt(agent)
    return {
      agentId: agent.agentId,
      name: agent.name,
      state: agent.state,
      lastEventAt: agent.lastEventAt,
      ...(exitedAt === undefined ? {} : { exitedAt }),
    }
  }
}

function heldWorktrees(held: HeldAllocations): HeldWorktree[] {
  return [...held].map(([branch, { allocation }]) => ({
    gitRoot: allocation.ref?.gitRoot as string,
    branch,
    ...(allocation.ref?.base === undefined ? {} : { base: allocation.ref.base }),
  }))
}

/**
 * Every agent-chat worktree this machine is holding, classified.
 *
 * `roster` is the agent log's view, passed in rather than read here: the log
 * lives behind the broker, and a sweep that could not run without one would be
 * useless in exactly the situation it is for.
 */
export async function sweepWorktrees(
  roster: readonly AgentIdentity[],
  options: SweepOptions = {},
): Promise<SweptWorktree[]> {
  // The clock is read before runtime state, so an allocation written after `now` is never judged by it.
  const now = (options.now ?? Date.now)()
  const held = await heldByRuntimeState()
  const swept = await platformSweepWorktrees({
    ...(options.roots === undefined ? {} : { roots: options.roots }),
    held: heldWorktrees(held),
    branchPrefix: BRANCH_PREFIX,
    list: options.list ?? porcelain,
    now: () => now,
    ownerOf: ownerOf(roster),
  })
  return Promise.all(swept.map(entry => judgeByProductPolicy(entry, held)))
}

/**
 * The package judges a tree's files by its own ignored-file list, which misses this repo's build
 * outputs and paid data, so the lifecycle verdict is kept and the work verdict is re-made under
 * agent-chat's policy (`unsaved-work.ts`). Ownership is joined on the branch, or on a live agent's
 * cwd (CC-277); an unknown owner is not a reason to destroy commits.
 */
async function judgeByProductPolicy(entry: SweptWorktree, held: HeldAllocations): Promise<SweptWorktree> {
  if (entry.status === 'held' || entry.status === 'in-grace') return entry
  const base = held.get(entry.branch)?.allocation.ref?.base ?? 'HEAD'
  const safety = await inspectForRelease(entry.gitRoot, entry.worktree, entry.branch, base)
  const unsafe = safety.dirty || safety.unmerged
  return {
    ...entry,
    status: unsafe ? 'holds-work' : 'reclaimable',
    detail: unsafe
      ? [safety.dirty && 'uncommitted changes', safety.unmerged && 'commits that exist nowhere else']
          .filter(Boolean)
          .join(' and ')
      : entry.agent === undefined
        ? 'no agent in the log claims this branch, and it holds nothing'
        : `${entry.agent.name} is ${entry.agent.state}, and it holds nothing`,
  }
}

/**
 * Destroy one swept worktree and its branch, and forget the allocation.
 *
 * Refuses anything not `reclaimable` unless forced, so the classification above
 * is the guard rather than advice, and re-checks the work before acting on it
 * (TP-640). Clearing the runtime state is what stops the
 * next sweep re-reporting an allocation that is already gone.
 */
export async function reclaim(
  entry: SweptWorktree,
  options: { force?: boolean } = {},
): Promise<{ ok: boolean; reason?: string }> {
  if (entry.status !== 'reclaimable' && options.force !== true)
    return { ok: false, reason: `${entry.branch} is ${entry.status} — ${entry.detail}` }

  const alloc = (await heldByRuntimeState()).get(entry.branch)
  const allocation: Allocation = alloc?.allocation ?? {
    cwd: entry.worktree,
    ref: { branch: entry.branch, worktree: entry.worktree, gitRoot: entry.gitRoot },
  }
  // The report may be stale: work written after `classify` ran is not in it.
  if (options.force !== true) {
    const base = allocation.ref?.base ?? 'HEAD'
    const safety = await inspectForRelease(entry.gitRoot, entry.worktree, entry.branch, base)
    if (safety.dirty || safety.unmerged)
      return { ok: false, reason: `${entry.branch} gained work since the sweep — ${describeRefusal(safety)}` }
  }
  // Forced at the strategy: the grace window was judged in `classify`, on a
  // `stoppedAt` this call site does not have, and the work check just re-ran.
  const released = await worktreeStrategy.release(
    { agentId: alloc?.agentId ?? '', agentName: entry.agent?.name ?? entry.branch, baseCwd: entry.gitRoot },
    allocation,
    { force: true },
  )
  if (released && alloc !== undefined) fs.rmSync(runtimeStatePath(alloc.agentId), { force: true })
  return released ? { ok: true } : { ok: false, reason: `git would not release ${entry.worktree}` }
}
