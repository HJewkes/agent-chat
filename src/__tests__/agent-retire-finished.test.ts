import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BrokerCore, type Conn } from '../broker/core.js'
import { openServices } from '../broker/daemon.js'
import { EventLog } from '../broker/event-log.js'
import { Registry } from '../broker/registry.js'
import { Supervisor } from '../agents/supervisor.js'
import { RECLAIM_GRACE_MS } from '../agents/isolation/worktree.js'
import {
  retireFinished,
  SCOPE_REQUIRED,
  type FinishedRetirePort,
} from '../agents/isolation/retire-finished.js'
import type { ShepherdRun } from '../agents/isolation/shepherd-skip.js'
import type { AgentIdentity, ServerMessage } from '../protocol.js'
import { autoAttach } from './broker-harness.js'

/**
 * CC-323: `agent retire --finished` retires every finished agent in scope that
 * holds no work, through the same `Supervisor.retire` a single-name retire uses.
 */

const tmpDirs: string[] = []
let core: BrokerCore
let sup: Supervisor
let stopAutoAttach: () => void

const tmp = (prefix: string): string => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)))
  tmpDirs.push(dir)
  return dir
}

const git = (args: string[], cwd: string): string =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim()

function makeRepo(): string {
  const dir = tmp('bulk-repo-')
  git(['init', '-b', 'main'], dir)
  git(['config', 'user.email', 'test@example.com'], dir)
  git(['config', 'user.name', 'Test'], dir)
  git(['config', 'commit.gpgsign', 'false'], dir)
  fs.writeFileSync(path.join(dir, 'README.md'), 'seed\n')
  git(['add', '.'], dir)
  git(['commit', '-m', 'seed'], dir)
  return dir
}

/** A push made as a fetch from the bare side, so a machine-wide pre-push hook cannot fail the fixture. */
function publish(dir: string, branch: string, track = false): void {
  const origin = git(['remote', 'get-url', 'origin'], dir)
  git(['fetch', '-q', dir, `${branch}:${branch}`], origin)
  git(['fetch', '-q', 'origin'], dir)
  if (track) git(['branch', '-q', `--set-upstream-to=origin/${branch}`, branch], dir)
}

function repoWithOrigin(): string {
  const repo = makeRepo()
  const origin = tmp('bulk-origin-')
  git(['init', '--bare', '-b', 'main'], origin)
  git(['remote', 'add', 'origin', origin], repo)
  publish(repo, 'main')
  return repo
}

const commitIn = (dir: string, file: string): void => {
  fs.writeFileSync(path.join(dir, file), 'work\n')
  git(['add', file], dir)
  git(['commit', '-m', `add ${file}`], dir)
}

async function spawnIn(
  name: string,
  repo: string,
  over: Record<string, unknown> = {},
): Promise<AgentIdentity> {
  const spawned = await sup.spawn({
    name,
    profile: 'explorer',
    brief: 'do the task',
    requestedBy: 'coord-a',
    cwd: repo,
    isolation: 'worktree' as const,
    surface: 'headless' as const,
    spawnerConfigDir: tmp('bulk-account-'),
    ...over,
  })
  expect(spawned.reason).toBeUndefined()
  return core.agents.get(spawned.agentId as string)!
}

async function exit(agent: AgentIdentity): Promise<void> {
  const recordExit = (sup as unknown as { recordExit: (id: string, o: unknown) => Promise<void> }).recordExit
  await recordExit.call(sup, agent.agentId, { code: 0, signal: null })
}

/** Past the reclaim grace window, so the retire's own release does not refuse on time alone. */
const pastGrace = (): void => void vi.setSystemTime(Date.now() + RECLAIM_GRACE_MS + 1_000)

async function finishedIn(name: string, repo: string): Promise<AgentIdentity> {
  const agent = await spawnIn(name, repo)
  await exit(agent)
  return agent
}

const stateOf = (name: string): string | undefined =>
  core.agents.roster({ includeRetired: true }).findLast(a => a.name === name)?.state

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  const home = tmp('bulk-home-')
  process.env.AGENT_CHAT_HOME = home
  fs.writeFileSync(path.join(home, 'config.json'), '{"worktreeBudget": 12}')
  const events = new EventLog(path.join(home, 'events.db'))
  core = new BrokerCore(() => undefined, { events, registry: new Registry<Conn>() })
  stopAutoAttach = autoAttach(core)
  sup = new Supervisor(core, {
    surface: {
      platform: 'linux',
      spawn: () => ({ pid: 4242, unref: () => undefined, once: () => undefined }),
    },
  })
})

afterEach(() => {
  stopAutoAttach()
  sup.close()
  vi.useRealTimers()
  delete process.env.AGENT_CHAT_HOME
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

describe('the skip rules', () => {
  // Kills: liveBlocker returning undefined for a live agent.
  it('skips a live agent and leaves it running', async () => {
    await spawnIn('cc-live', makeRepo())
    await vi.waitFor(() => expect(stateOf('cc-live')).toBe('live'))

    const out = await sup.retireFinished({ prefix: 'cc-' })

    expect(out.plan).toEqual([{ name: 'cc-live', action: 'skip', reason: 'live' }])
    expect(out.results).toEqual([])
    expect(stateOf('cc-live')).toBe('live')
  })

  // Kills: `uncommitted` reporting a non-empty `git status --porcelain` as clean.
  it('skips a tree with uncommitted changes', async () => {
    const agent = await finishedIn('cc-dirty', makeRepo())
    fs.writeFileSync(path.join(agent.cwd, 'draft.txt'), 'unsaved\n')
    pastGrace()

    const out = await sup.retireFinished({ prefix: 'cc-' })

    expect(out.plan[0]).toMatchObject({ action: 'skip', reason: `uncommitted changes in ${agent.cwd}` })
    expect(fs.existsSync(path.join(agent.cwd, 'draft.txt'))).toBe(true)
  })

  // Kills M2 and M19: a status read that leaves out ignored-but-tracked or untracked files.
  it('skips a tree whose only change is a tracked file that .gitignore also matches', async () => {
    const repo = makeRepo()
    fs.writeFileSync(path.join(repo, 'kept.log'), 'v1\n')
    git(['add', '-f', 'kept.log'], repo)
    fs.writeFileSync(path.join(repo, '.gitignore'), '*.log\n')
    git(['add', '.gitignore'], repo)
    git(['commit', '-m', 'track an ignored file'], repo)
    const agent = await finishedIn('cc-ignored', repo)
    fs.writeFileSync(path.join(agent.cwd, 'kept.log'), 'v2\n')
    pastGrace()

    const out = await sup.retireFinished({ prefix: 'cc-' })

    expect(out.plan[0]).toMatchObject({ action: 'skip', reason: `uncommitted changes in ${agent.cwd}` })
  })

  it('skips an untracked file even when status.showUntrackedFiles is off', async () => {
    const repo = makeRepo()
    git(['config', 'status.showUntrackedFiles', 'no'], repo)
    const agent = await finishedIn('cc-untracked', repo)
    fs.writeFileSync(path.join(agent.cwd, 'new.ts'), 'x\n')
    pastGrace()

    const out = await sup.retireFinished({ prefix: 'cc-' })

    expect(out.plan[0]).toMatchObject({ action: 'skip', reason: `uncommitted changes in ${agent.cwd}` })
  })

  // Kills: `unpushed` ignoring a non-empty `git rev-list @{u}..HEAD`.
  it('skips a tree with commits ahead of its upstream', async () => {
    const agent = await spawnIn('cc-ahead', repoWithOrigin())
    commitIn(agent.cwd, 'one.ts')
    publish(agent.cwd, 'agent-chat/cc-ahead', true)
    commitIn(agent.cwd, 'two.ts')
    await exit(agent)
    pastGrace()

    const out = await sup.retireFinished({ prefix: 'cc-' })

    expect(out.plan[0]).toMatchObject({
      action: 'skip',
      reason: `1 commit(s) in ${agent.cwd} are not on upstream origin/agent-chat/cc-ahead`,
    })
    expect(stateOf('cc-ahead')).toBe('exited')
  })

  // Kills: treating a branch with no upstream as pushed instead of comparing it with the default branch.
  it('skips a branch with no upstream that holds commits not on the default branch', async () => {
    const agent = await spawnIn('cc-local', makeRepo())
    commitIn(agent.cwd, 'feature.ts')
    await exit(agent)
    pastGrace()

    const out = await sup.retireFinished({ prefix: 'cc-' })

    expect(out.plan[0]).toMatchObject({
      action: 'skip',
      reason: `1 commit(s) in ${agent.cwd} are not on the default branch main (no upstream)`,
    })
  })

  // Kills: adopterBlocker returning undefined while an unretired agent works in the tree (CC-141).
  it('skips an agent whose worktree an unretired adopter still works in', async () => {
    const owner = await finishedIn('cc-owner', makeRepo())
    await spawnIn('heir', owner.cwd, { worktree: owner.cwd, isolation: 'worktree' })
    pastGrace()

    const out = await sup.retireFinished({ prefix: 'cc-' })

    expect(out.plan).toEqual([
      { name: 'cc-owner', action: 'skip', reason: 'heir (not retired) still works in its worktree' },
    ])
    expect(fs.existsSync(owner.cwd)).toBe(true)
  })

  /** Runs `act` once planning is over, just before the first planned retire starts. */
  const afterPlanning = (act: () => Promise<void> | void): void => {
    const retireById = sup.retireById.bind(sup)
    vi.spyOn(sup, 'retireById').mockImplementationOnce(async (...args) => {
      await act()
      return retireById(...args)
    })
  }

  // Kills: `worktreeTenancy` dropped, on the grounds that the plan already looked.
  it('refuses the retire when another agent moves into the folder after planning', async () => {
    const owner = await finishedIn('cc-owner', makeRepo())
    pastGrace()
    afterPlanning(async () => {
      await spawnIn('heir', owner.cwd, { worktree: owner.cwd, isolation: 'worktree' })
    })

    const out = await sup.retireFinished({ prefix: 'cc-' })

    expect(out.plan).toEqual([{ name: 'cc-owner', action: 'retire' }])
    expect(out.results[0]).toMatchObject({ ok: false, reason: expect.stringContaining('heir (not retired)') })
    expect(stateOf('cc-owner')).toBe('exited')
    expect(fs.existsSync(owner.cwd)).toBe(true)
  })

  // Kills: `worktreeTenancy` reading a path the pass remembered.
  it('refuses the retire when a link the plan resolved elsewhere now leads into the folder', async () => {
    const owner = await finishedIn('cc-owner', makeRepo())
    const link = path.join(tmp('bulk-link-'), 'work')
    fs.symlinkSync(tmp('bulk-elsewhere-'), link)
    const mover = await spawnIn('mover', link, { isolation: 'none' })
    expect(mover.cwd).toBe(link)
    pastGrace()
    afterPlanning(() => {
      fs.unlinkSync(link)
      fs.symlinkSync(owner.cwd, link)
    })

    const out = await sup.retireFinished({ prefix: 'cc-' })

    expect(out.plan).toEqual([{ name: 'cc-owner', action: 'retire' }])
    expect(out.results[0]).toMatchObject({
      ok: false,
      reason: expect.stringContaining('mover (not retired)'),
    })
    expect(fs.existsSync(owner.cwd)).toBe(true)
  })

  // Kills: `uncommitted` treating a failed `git status` as a clean tree.
  it('skips a tree git cannot read, and says so', async () => {
    const agent = await finishedIn('cc-broken', makeRepo())
    fs.writeFileSync(path.join(agent.cwd, '.git'), 'gitdir: /nonexistent/gitdir\n')
    pastGrace()

    const out = await sup.retireFinished({ prefix: 'cc-' })

    expect(out.plan[0]).toMatchObject({ action: 'skip', reason: `could not read git status in ${agent.cwd}` })
    expect(stateOf('cc-broken')).toBe('exited')
  })

  it('retires a branch pushed without -u, since origin/<branch> holds its commits', async () => {
    const agent = await spawnIn('cc-pushed', repoWithOrigin())
    commitIn(agent.cwd, 'feature.ts')
    publish(agent.cwd, 'agent-chat/cc-pushed')
    await exit(agent)
    pastGrace()

    const out = await sup.retireFinished({ prefix: 'cc-' })

    expect(out.plan).toEqual([{ name: 'cc-pushed', action: 'retire' }])
    expect(out.results).toEqual([{ name: 'cc-pushed', ok: true }])
  })
})

describe('a Shepherd fixer whose commits went to its parent branch (CC-1581)', () => {
  const parent = 'agent-chat/cc-parent'

  /** Publishes the fixer's branch under the parent's name only, as a fixer's `git push origin HEAD:<parent>` does. */
  async function fixerPushedToParent(): Promise<AgentIdentity> {
    const agent = await spawnIn('cc-fixer-s1', repoWithOrigin())
    commitIn(agent.cwd, 'fix.ts')
    const origin = git(['remote', 'get-url', 'origin'], agent.cwd)
    git(['fetch', '-q', agent.cwd, `agent-chat/cc-fixer-s1:${parent}`], origin)
    git(['fetch', '-q', 'origin'], agent.cwd)
    return agent
  }

  // Kills: dropping the origin-branch fallback from `unpushed` (skipped) or from the release (retire fails).
  it('retires a fixer whose HEAD origin holds under the parent branch', async () => {
    const agent = await fixerPushedToParent()
    await exit(agent)
    pastGrace()

    const out = await sup.retireFinished({ prefix: 'cc-' })

    expect(out.plan).toEqual([{ name: 'cc-fixer-s1', action: 'retire' }])
    expect(out.results).toEqual([{ name: 'cc-fixer-s1', ok: true }])
  })

  // Kills: originBranchHolding ignoring ancestry (any live origin branch, without --contains or merge-base).
  it('skips a fixer with a commit made after the push to the parent', async () => {
    const agent = await fixerPushedToParent()
    commitIn(agent.cwd, 'more.ts')
    await exit(agent)
    pastGrace()

    const out = await sup.retireFinished({ prefix: 'cc-' })

    expect(out.plan[0]).toMatchObject({
      action: 'skip',
      reason: `2 commit(s) in ${agent.cwd} are not on the default branch origin/HEAD (no upstream)`,
    })
  })

  // Kills: trusting the stale local tracking ref without the fresh ls-remote.
  it('skips a fixer whose parent branch origin deleted, even with a stale tracking ref', async () => {
    const agent = await fixerPushedToParent()
    git(['branch', '-q', '-D', parent], git(['remote', 'get-url', 'origin'], agent.cwd))
    await exit(agent)
    pastGrace()

    const out = await sup.retireFinished({ prefix: 'cc-' })

    expect(out.plan[0]).toMatchObject({
      action: 'skip',
      reason: expect.stringMatching(/not on the default branch/),
    })
    expect(stateOf('cc-fixer-s1')).toBe('exited')
  })
})

describe('a mixed set', () => {
  it('retires the clean finished agents, skips the rest, and never touches another scope', async () => {
    const repo = makeRepo()
    const clean = await finishedIn('cc-clean', repo)
    const dirty = await finishedIn('cc-dirty', repo)
    fs.writeFileSync(path.join(dirty.cwd, 'draft.txt'), 'unsaved\n')
    await spawnIn('cc-live', repo)
    await finishedIn('other-clean', repo)
    await vi.waitFor(() => expect(stateOf('cc-live')).toBe('live'))
    pastGrace()

    const out = await sup.retireFinished({ prefix: 'cc-' })

    expect(out.plan.map(e => [e.name, e.action])).toEqual([
      ['cc-clean', 'retire'],
      ['cc-dirty', 'skip'],
      ['cc-live', 'skip'],
    ])
    expect(out).toMatchObject({ ok: true, results: [{ name: 'cc-clean', ok: true }] })
    expect(fs.existsSync(clean.cwd)).toBe(false)
    expect([stateOf('cc-dirty'), stateOf('cc-live'), stateOf('other-clean')]).toEqual([
      'exited',
      'live',
      'exited',
    ])
  })

  it('scopes by spawner', async () => {
    const repo = makeRepo()
    await finishedIn('mine', repo)
    const theirs = await spawnIn('theirs', repo, { requestedBy: 'coord-b' })
    await exit(theirs)
    pastGrace()

    const out = await sup.retireFinished({ spawner: 'coord-a' })

    expect(out.plan).toEqual([{ name: 'mine', action: 'retire' }])
    expect(stateOf('theirs')).toBe('exited')
  })
})

describe('scope and dry run', () => {
  // Kills: dropping the early refusal, which would answer ok with an empty plan.
  it('refuses a call with neither --spawner nor --prefix, and retires nothing', async () => {
    await finishedIn('cc-clean', makeRepo())
    pastGrace()

    const out = await sup.retireFinished({ prefix: ' ' })

    expect(out).toEqual({ ok: false, reason: SCOPE_REQUIRED, plan: [], results: [] })
    expect(stateOf('cc-clean')).toBe('exited')
  })

  // Kills: ignoring dryRun and retiring the planned agents.
  it('changes nothing on a dry run', async () => {
    const agent = await finishedIn('cc-clean', makeRepo())
    pastGrace()
    const rowsBefore = core.events.agentEvents().length

    const out = await sup.retireFinished({ prefix: 'cc-', dryRun: true })

    expect(out).toEqual({ ok: true, plan: [{ name: 'cc-clean', action: 'retire' }], results: [] })
    expect(stateOf('cc-clean')).toBe('exited')
    expect(fs.existsSync(agent.cwd)).toBe(true)
    expect(core.events.agentEvents()).toHaveLength(rowsBefore)
  })
})

describe('a failed retire', () => {
  // Kills: stopping the loop at the first failed result.
  it('does not stop the rest, and is reported', async () => {
    const repo = makeRepo()
    const recent = await spawnIn('cc-a-recent', repo)
    const older = await finishedIn('cc-b-older', repo)
    pastGrace()
    await exit(recent)

    const out = await sup.retireFinished({ prefix: 'cc-' })

    expect(out.plan.map(e => e.action)).toEqual(['retire', 'retire'])
    expect(out.ok).toBe(false)
    expect(out.results).toEqual([
      { name: 'cc-a-recent', ok: false, reason: expect.stringMatching(/reclaim grace window/) },
      { name: 'cc-b-older', ok: true },
    ])
    expect(fs.existsSync(older.cwd)).toBe(false)
    expect(stateOf('cc-a-recent')).toBe('exited')
  })
})

describe('the broker frame', () => {
  it('answers retire_finished with the plan, and each result with its retire caveat', async () => {
    process.env.AGENT_CHAT_HOME = tmp('bulk-services-')
    const services = openServices(true)
    try {
      services.core.append({
        kind: 'agent_spawned',
        actor: 'coord-a',
        target: 'cc-done',
        msgId: 'a1',
        body: 'w',
      })
      services.core.append({ kind: 'agent_exited', actor: 'cc-done', ref: 'a1', meta: { code: '0' } })
      const frames: ServerMessage[] = []
      const conn = {
        write: (line: string) => frames.push(JSON.parse(line) as ServerMessage),
      } as unknown as Conn

      services.socketServer.handleMessage(conn, { t: 'retire_finished', prefix: 'cc-' })
      await expect.poll(() => frames.length).toBe(1)

      expect(frames[0]).toEqual({
        t: 'retire_finished_result',
        ok: true,
        plan: [{ name: 'cc-done', action: 'retire' }],
        results: [
          { name: 'cc-done', ok: true, reason: expect.stringMatching(/no record of what cc-done held/) },
        ],
      })
    } finally {
      services.socketServer.close()
      services.core.close()
    }
  })

  it.each([
    ['prefix 5', { prefix: 5 }],
    ['spawner an object', { spawner: { x: 1 } }],
    ['dryRun a string', { prefix: 'cc-', dryRun: 'yes' }],
  ])('replies ok:false to a malformed frame (%s) and keeps answering', async (_label, fields) => {
    process.env.AGENT_CHAT_HOME = tmp('bulk-services-')
    const services = openServices(true)
    try {
      const frames: ServerMessage[] = []
      const conn = {
        write: (line: string) => frames.push(JSON.parse(line) as ServerMessage),
      } as unknown as Conn

      services.socketServer.handleMessage(conn, { t: 'retire_finished', ...fields } as never)
      await expect.poll(() => frames.length).toBe(1)
      services.socketServer.handleMessage(conn, { t: 'retire_finished', prefix: 'cc-' })
      await expect.poll(() => frames.length).toBe(2)

      expect(frames[0]).toMatchObject({ t: 'retire_finished_result', ok: false, plan: [], results: [] })
      expect(frames[1]).toMatchObject({ t: 'retire_finished_result', ok: true })
    } finally {
      services.socketServer.close()
      services.core.close()
    }
  })
})

describe('the supervisor feeding the port', () => {
  const internals = (): { live: Map<string, unknown>; parking: Map<string, string> } =>
    sup as unknown as { live: Map<string, unknown>; parking: Map<string, string> }

  // Kills M19: the supervisor dropping `tracked = this.live.has(agentId)`.
  it('skips an exited agent the supervisor still tracks, and retires one it does not', async () => {
    const repo = makeRepo()
    const tracked = await finishedIn('cc-tracked', repo)
    await finishedIn('cc-gone', repo)
    internals().live.set(tracked.agentId, {})
    pastGrace()

    const out = await sup.retireFinished({ prefix: 'cc-', dryRun: true })

    expect(out.plan).toEqual([
      { name: 'cc-tracked', action: 'skip', reason: 'exited, but its process is still running' },
      { name: 'cc-gone', action: 'retire' },
    ])
  })

  // Kills M20: the supervisor reading `parking` by name, when it is keyed by agentId.
  it('skips the agent whose id is being parked, not its namesake', async () => {
    const repo = makeRepo()
    const old = await finishedIn('cc-twin', repo)
    pastGrace()
    expect((await sup.retire('cc-twin')).ok).toBe(true)
    const twin = await finishedIn('cc-twin', repo)
    await finishedIn('cc-other', repo)
    internals().parking.set(twin.agentId, twin.cwd)
    pastGrace()

    const out = await sup.retireFinished({ prefix: 'cc-', dryRun: true })

    expect(old.agentId).not.toBe(twin.agentId)
    expect(out.plan).toEqual([
      { name: 'cc-twin', action: 'skip', reason: 'being parked' },
      { name: 'cc-other', action: 'retire' },
    ])
  })
})

describe('the recheck and parking rules, against a fake port', () => {
  const agent = (name: string, over: Partial<AgentIdentity> = {}): AgentIdentity =>
    ({
      agentId: `id-${name}`,
      name,
      state: 'exited',
      origin: 'spawned',
      spawnedBy: 'coord-a',
      cwd: '',
      ...over,
    }) as AgentIdentity

  function portFor(roster: AgentIdentity[], over: Partial<FinishedRetirePort> = {}): FinishedRetirePort {
    return {
      roster: () => roster,
      events: () => [],
      tracked: () => false,
      parking: () => false,
      current: id => roster.find(a => a.agentId === id),
      presence: () => 'none',
      retire: () => Promise.resolve({ ok: true }),
      ...over,
    }
  }

  // Kills M2: liveBlocker ignoring `tracked` for an agent whose state is already exited.
  it('skips an exited agent whose process the broker still tracks, and says why', async () => {
    const detached = agent('cc-detached')
    const retired: string[] = []
    const port = portFor([detached], {
      tracked: () => true,
      retire: agentId => {
        retired.push(agentId)
        return Promise.resolve({ ok: true })
      },
    })

    const out = await retireFinished(port, { prefix: 'cc-' })

    expect(out.plan).toEqual([
      { name: 'cc-detached', action: 'skip', reason: 'exited, but its process is still running' },
    ])
    expect(retired).toEqual([])
  })

  // Kills M9: dropping the liveness recheck before each retire.
  it('refuses to retire an agent that went live after the plan', async () => {
    const first = agent('cc-1')
    const second = agent('cc-2')
    const retired: string[] = []
    const port = portFor([first, second], {
      retire: agentId => {
        retired.push(agentId)
        second.state = 'live'
        return Promise.resolve({ ok: true })
      },
    })

    const out = await retireFinished(port, { prefix: 'cc-' })

    expect(retired).toEqual([first.agentId])
    expect(out.results[1]).toEqual({ name: 'cc-2', ok: false, reason: 'became live after the plan' })
  })

  // Kills M10: dropping the identity recheck before each retire.
  it('refuses to retire when the name now belongs to another agent', async () => {
    const first = agent('cc-1')
    const port = portFor([first], {
      current: () => agent('cc-other', { agentId: first.agentId }),
    })

    const out = await retireFinished(port, { prefix: 'cc-' })

    expect(out.results).toEqual([{ name: 'cc-1', ok: false, reason: 'no longer the agent the plan named' }])
  })

  // Kills M4 and M20: ignoring the parking state, in the plan or by reading the wrong id.
  it('skips only the agent that is being parked', async () => {
    const parked = agent('cc-parked')
    const other = agent('cc-other')
    const port = portFor([parked, other], { parking: id => id === parked.agentId })

    const out = await retireFinished(port, { prefix: 'cc-', dryRun: true })

    expect(out.plan).toEqual([
      { name: 'cc-parked', action: 'skip', reason: 'being parked' },
      { name: 'cc-other', action: 'retire' },
    ])
  })
})

describe('open PRs and Shepherd runs (CC-904)', () => {
  let openPr = false
  let runs: ShepherdRun[] = []

  beforeEach(() => {
    sup.close()
    openPr = false
    runs = []
    sup = new Supervisor(core, {
      surface: {
        platform: 'linux',
        spawn: () => ({ pid: 4242, unref: () => undefined, once: () => undefined }),
      },
      shepherdSkip: { activeRuns: () => Promise.resolve(runs), hasOpenPr: () => Promise.resolve(openPr) },
    })
  })

  it('skips an implementer whose branch has an open PR, in the plan and the dry run', async () => {
    const repo = repoWithOrigin()
    const agent = await finishedIn('cc-open', repo)
    publish(repo, `agent-chat/${agent.name}`)
    openPr = true
    pastGrace()

    const dry = await sup.retireFinished({ prefix: 'cc-', dryRun: true })
    const out = await sup.retireFinished({ prefix: 'cc-' })

    const skipped = [{ name: 'cc-open', action: 'skip', reason: 'open PR (Shepherd wakes it)' }]
    expect(dry.plan).toEqual(skipped)
    expect(out.plan).toEqual(skipped)
    expect(stateOf('cc-open')).toBe('exited')
  })

  it('retires an implementer whose PR is merged', async () => {
    const repo = repoWithOrigin()
    const agent = await finishedIn('cc-merged', repo)
    publish(repo, `agent-chat/${agent.name}`)
    pastGrace()

    const out = await sup.retireFinished({ prefix: 'cc-' })

    expect(out.plan).toEqual([{ name: 'cc-merged', action: 'retire' }])
    expect(out.results).toEqual([{ name: 'cc-merged', ok: true }])
  })

  const registered = (name: string): ShepherdRun => ({
    branch: `agent-chat/${name}`,
    names: [name],
    implementer: name,
    phase: 'review',
  })

  // CC-1325: Shepherd resumes a non-retired implementer warm, so the bulk retire keeps it while the PR is open.
  it('skips a Shepherd-registered implementer whose PR is open', async () => {
    const repo = repoWithOrigin()
    const agent = await finishedIn('cc-open', repo)
    publish(repo, `agent-chat/${agent.name}`)
    runs = [registered(agent.name)]
    openPr = true
    pastGrace()

    const out = await sup.retireFinished({ prefix: 'cc-' })

    expect(out.plan).toEqual([
      {
        name: 'cc-open',
        action: 'skip',
        reason: 'open PR on agent-chat/cc-open (kept until merged or closed)',
      },
    ])
    expect(stateOf('cc-open')).toBe('exited')
  })

  it('retires a Shepherd-registered implementer once its PR is merged', async () => {
    const repo = repoWithOrigin()
    const agent = await finishedIn('cc-merged', repo)
    publish(repo, `agent-chat/${agent.name}`)
    runs = [registered(agent.name)]
    pastGrace()

    const out = await sup.retireFinished({ prefix: 'cc-' })

    expect(out.plan).toEqual([{ name: 'cc-merged', action: 'retire' }])
    expect(out.results).toEqual([{ name: 'cc-merged', ok: true }])
  })

  describe('renamed branches and reviewers (CC-1499)', () => {
    let openBranches: string[] = []

    beforeEach(() => {
      sup.close()
      openBranches = []
      sup = new Supervisor(core, {
        surface: {
          platform: 'linux',
          spawn: () => ({ pid: 4242, unref: () => undefined, once: () => undefined }),
        },
        shepherdSkip: {
          activeRuns: () => Promise.resolve(runs),
          hasOpenPr: () => Promise.resolve(false),
          openPrBranches: () => Promise.resolve(openBranches),
        },
      })
    })

    it('skips an implementer whose open PR is on its name plus a suffix', async () => {
      const repo = repoWithOrigin()
      const agent = await finishedIn('cc-tp-1-a', repo)
      publish(repo, `agent-chat/${agent.name}`)
      openBranches = ['agent-chat/cc-tp-1-a-v2']
      pastGrace()

      const out = await sup.retireFinished({ prefix: 'cc-', dryRun: true })

      expect(out.plan).toEqual([
        {
          name: 'cc-tp-1-a',
          action: 'skip',
          reason: 'open PR on agent-chat/cc-tp-1-a-v2 (kept until merged or closed)',
        },
      ])
    })

    it('skips an implementer on the branch of a Shepherd run that names it', async () => {
      const repo = repoWithOrigin()
      const agent = await finishedIn('cc-tp-2-a', repo)
      publish(repo, `agent-chat/${agent.name}`)
      runs = [
        { branch: 'agent-chat/other-name', names: [agent.name], implementer: agent.name, phase: 'review' },
      ]
      sup.close()
      sup = new Supervisor(core, {
        surface: {
          platform: 'linux',
          spawn: () => ({ pid: 4242, unref: () => undefined, once: () => undefined }),
        },
        shepherdSkip: {
          activeRuns: () => Promise.resolve(runs),
          hasOpenPr: (_root, branch) => Promise.resolve(branch === 'agent-chat/other-name'),
        },
      })
      pastGrace()

      const out = await sup.retireFinished({ prefix: 'cc-', dryRun: true })

      expect(out.plan[0]).toMatchObject({ name: 'cc-tp-2-a', action: 'skip' })
    })

    it('skips a reviewer whose task id matches an open PR branch', async () => {
      const repo = repoWithOrigin()
      const impl = await finishedIn('cc-tp-3-a', repo)
      publish(repo, `agent-chat/${impl.name}`)
      await finishedIn('cc-tp-3-review', repo)
      openBranches = ['agent-chat/cc-tp-3-a-v2']
      pastGrace()

      const out = await sup.retireFinished({ prefix: 'cc-tp-3-review', dryRun: true })

      expect(out.plan).toEqual([
        {
          name: 'cc-tp-3-review',
          action: 'skip',
          reason: 'open PR on agent-chat/cc-tp-3-a-v2 (kept until merged or closed)',
        },
      ])
    })

    it('does not let a stem claim a longer number', async () => {
      const repo = repoWithOrigin()
      const agent = await finishedIn('cc-tp-4', repo)
      publish(repo, `agent-chat/${agent.name}`)
      openBranches = ['agent-chat/cc-tp-40-v2']
      pastGrace()

      const out = await sup.retireFinished({ prefix: 'cc-', dryRun: true })

      expect(out.plan).toEqual([{ name: 'cc-tp-4', action: 'retire' }])
    })
  })

  it('retires an agent that holds no branch', async () => {
    const agent = await spawnIn('cc-nobranch', makeRepo(), { isolation: 'none' })
    await exit(agent)
    pastGrace()

    const out = await sup.retireFinished({ prefix: 'cc-' })

    expect(out.plan).toEqual([{ name: 'cc-nobranch', action: 'retire' }])
  })
})
