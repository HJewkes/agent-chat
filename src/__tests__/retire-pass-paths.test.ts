import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentEventRow } from '../broker/event-store.js'
import type { AgentIdentity } from '../protocol.js'
import { allocatedWorktree, parkBlocker } from '../agents/isolation/park.js'
import { retireFinished, type FinishedRetirePort } from '../agents/isolation/retire-finished.js'
import { retireMerged, type MergedRetirePort } from '../agents/isolation/retire-merged.js'

/** A clean-up pass resolves each path once while it plans; what park and retire check stays fresh. */

let root: string

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pass-paths-')))
})

afterEach(() => {
  vi.restoreAllMocks()
  fs.rmSync(root, { recursive: true, force: true })
})

const dir = (name: string): string => {
  const made = path.join(root, name)
  fs.mkdirSync(made, { recursive: true })
  return made
}

const agent = (name: string, cwd: string, over: Partial<AgentIdentity> = {}): AgentIdentity =>
  ({
    agentId: `id-${name}`,
    name,
    profile: 'implementer',
    state: 'exited',
    origin: 'spawned',
    spawnedBy: 'seat',
    cwd,
    ...over,
  }) as AgentIdentity

const allocated = (name: string, worktree: string, meta: Record<string, string> = {}): AgentEventRow =>
  ({
    kind: 'isolation_allocated',
    ref: `id-${name}`,
    meta: { strategy: 'worktree', gitRoot: root, worktree, branch: `agent-chat/${name}`, ...meta },
  }) as unknown as AgentEventRow

/** Every tree reads as clean and pushed. */
const cleanGit = async (args: readonly string[]): Promise<string> =>
  args[0] === 'rev-parse' ? 'origin/main' : ''

const finishedPort = (roster: AgentIdentity[], events: AgentEventRow[]): FinishedRetirePort => ({
  roster: () => roster,
  events: () => events,
  tracked: () => false,
  parking: () => false,
  current: id => roster.find(a => a.agentId === id),
  presence: () => 'none',
  retire: async () => ({ ok: true }),
  git: cleanGit,
})

const mergedPort = (roster: AgentIdentity[], events: AgentEventRow[]): MergedRetirePort => ({
  ...finishedPort(roster, events),
  lastReport: () => 'Status: DONE\nPR: acme/widget#7',
  treeHold: () => undefined,
  skip: { activeRuns: async () => [], hasOpenPr: async () => false },
  readPr: async () => ({ state: 'MERGED', head: { number: 7, headSha: 'a'.repeat(40) } }),
  park: async () => ({ ok: true }),
})

function fleet(): { roster: AgentIdentity[]; events: AgentEventRow[] } {
  const finished = Array.from({ length: 50 }, (_, i) => agent(`done-${i}`, dir(`done-${i}`)))
  const others = Array.from({ length: 150 }, (_, i) =>
    agent(`peer-${i}`, dir(`peer-${i % 30}`), { state: 'live' }),
  )
  return { roster: [...finished, ...others], events: finished.map(a => allocated(a.name, a.cwd)) }
}

/** How often each path under the test root was resolved, most first. */
function resolveCounts(): () => number[] {
  const spy = vi.spyOn(fs, 'realpathSync')
  return () => {
    const counts = new Map<string, number>()
    for (const [arg] of spy.mock.calls)
      if (String(arg).startsWith(root)) counts.set(String(arg), (counts.get(String(arg)) ?? 0) + 1)
    return [...counts.values()].sort((a, b) => b - a)
  }
}

describe('one planning pass', () => {
  // Kills: adopterBlocker calling canonicalPath directly.
  it('resolves each distinct path once for 50 finished agents on a 200-row roster', async () => {
    const { roster, events } = fleet()
    const counts = resolveCounts()

    const out = await retireFinished(finishedPort(roster, events), { prefix: 'done-', dryRun: true })

    expect(out.plan.filter(p => p.action === 'retire')).toHaveLength(50)
    expect(counts()).toHaveLength(80)
    expect(counts()[0]).toBe(1)
  })

  // Kills: occupantOf or adopterBlocker left uncached in the merged pass.
  it('resolves each distinct path once in the merged-PR pass', async () => {
    const { roster, events } = fleet()
    const counts = resolveCounts()

    const results = await retireMerged(mergedPort(roster, events))

    expect(results.filter(r => r.action === 'retired')).toHaveLength(50)
    expect(counts()).toHaveLength(80)
    expect(counts()[0]).toBe(1)
  })

  it('plans adopted, assigned, symlinked and missing worktrees by where they really are', async () => {
    const link = path.join(root, 'link')
    fs.symlinkSync(dir('linked/src'), link)
    const gone = path.join(root, 'gone')
    const roster = [
      agent('adopted', dir('adopted')),
      agent('heir', dir('adopted/src')),
      agent('assigned', dir('assigned')),
      agent('owner', dir('assigned')),
      agent('linked', dir('linked')),
      agent('through-link', link),
      agent('gone', gone),
      agent('gone-heir', path.join(gone, 'src')),
      agent('alone', dir('alone')),
      agent('alone-prefix', dir('alone-2')),
    ]
    const events = [
      allocated('adopted', dir('adopted')),
      allocated('assigned', dir('assigned'), { assigned: 'true' }),
      allocated('linked', dir('linked')),
      allocated('gone', gone),
      allocated('alone', dir('alone')),
    ]

    const out = await retireFinished(finishedPort(roster, events), { spawner: 'seat', dryRun: true })

    const reasons = Object.fromEntries(out.plan.map(p => [p.name, p.reason]))
    expect(reasons).toMatchObject({
      adopted: 'heir (not retired) still works in its worktree',
      assigned: undefined,
      linked: 'through-link (not retired) still works in its worktree',
      gone: 'gone-heir (not retired) still works in its worktree',
      alone: undefined,
    })
  })
})

describe('a folder that gains a tenant after it was planned', () => {
  // Kills: park's checks reading the pass's remembered paths.
  it('is not parked when a link the pass already resolved now points into it', async () => {
    const tree = dir('tree')
    const link = path.join(root, 'link')
    fs.symlinkSync(dir('elsewhere'), link)
    const worker = agent('worker', tree)
    const roster = [worker, agent('mover', link, { state: 'live' })]
    const events = [allocated('worker', tree)]
    const retire = vi.fn(async () => ({ ok: true }))
    const port: MergedRetirePort = {
      ...mergedPort(roster, events),
      retire,
      park: async () => {
        fs.unlinkSync(link)
        fs.symlinkSync(tree, link)
        const reason = parkBlocker(worker, false, allocatedWorktree(events, worker.agentId), roster)
        return reason === undefined ? { ok: true } : { ok: false, reason }
      },
    }

    const results = await retireMerged(port)

    expect(results).toEqual([
      expect.objectContaining({ action: 'kept', reason: `mover is live in ${tree}; not parked` }),
    ])
    expect(retire).not.toHaveBeenCalled()
  })
})
