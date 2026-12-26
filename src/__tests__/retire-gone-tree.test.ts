import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BrokerCore, type Conn } from '../broker/core.js'
import { EventLog } from '../broker/event-log.js'
import { Registry } from '../broker/registry.js'
import { Supervisor } from '../agents/supervisor.js'
import type { MergedPr } from '../agents/isolation/merged-pr.js'
import { NoPrHostError } from '../agents/isolation/pr-host.js'
import { isPlainWorker, STALE_AFTER_MS } from '../agents/isolation/retire-finished.js'
import type { AgentIdentity } from '../protocol.js'
import { autoAttach } from './broker-harness.js'

/** CC-1758: what the stale pass does with a parked worker, whose tree is gone and whose branch remains. */

const tmpDirs: string[] = []
let core: BrokerCore
let sup: Supervisor
let stopAutoAttach: () => void
let openPr: () => Promise<boolean>
let merged: (branch: string) => Promise<MergedPr[]>

const tmp = (prefix: string): string => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)))
  tmpDirs.push(dir)
  return dir
}

const git = (args: string[], cwd: string): string =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim()

/** A push made as a fetch from the bare side, so a machine-wide pre-push hook cannot fail the fixture. */
function publish(repo: string, refspec: string): void {
  git(['fetch', '-q', repo, refspec], git(['remote', 'get-url', 'origin'], repo))
  git(['fetch', '-q', 'origin'], repo)
}

const deleteOnOrigin = (repo: string, branch: string): string =>
  git(['branch', '-q', '-D', branch], git(['remote', 'get-url', 'origin'], repo))

function repoWithOrigin(): string {
  const repo = tmp('gone-repo-')
  const origin = tmp('gone-origin-')
  git(['init', '-q', '-b', 'main'], repo)
  git(['config', 'user.email', 'test@example.com'], repo)
  git(['config', 'user.name', 'Test'], repo)
  git(['config', 'commit.gpgsign', 'false'], repo)
  git(['commit', '-q', '--allow-empty', '-m', 'seed'], repo)
  git(['init', '-q', '--bare', '-b', 'main'], origin)
  git(['remote', 'add', 'origin', origin], repo)
  publish(repo, 'main:main')
  return repo
}

const commitIn = (dir: string, file: string): string => {
  fs.writeFileSync(path.join(dir, file), 'work\n')
  git(['add', file], dir)
  git(['commit', '-q', '-m', `add ${file}`], dir)
  return git(['rev-parse', 'HEAD'], dir)
}

const branchOf = (name: string): string => `agent-chat/${name}`
const tipOf = (repo: string, name: string): string => git(['rev-parse', branchOf(name)], repo)
const stateOf = (agent: AgentIdentity): string | undefined => core.agents.get(agent.agentId)?.state

/** An agent with one commit, its tree removed and its exit over a day old. */
async function parkedAgent(name: string, repo: string, profile = 'explorer') {
  const spawned = await sup.spawn({
    name,
    profile,
    brief: 'do the task',
    requestedBy: 'seat-x',
    cwd: repo,
    isolation: 'worktree',
    surface: 'headless',
    spawnerConfigDir: tmp('gone-account-'),
  })
  expect(spawned.reason).toBeUndefined()
  const agent = core.agents.get(spawned.agentId as string)!
  const head = commitIn(agent.cwd, 'work.ts')
  const recordExit = (sup as unknown as { recordExit: (id: string, o: unknown) => Promise<void> }).recordExit
  await recordExit.call(sup, agent.agentId, { code: 0, signal: null })
  git(['worktree', 'remove', '--force', agent.cwd], repo)
  vi.setSystemTime(Date.now() + STALE_AFTER_MS + 60_000)
  return { agent, head }
}

const pass = () => sup.retireFinished({ stale: true })

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  const home = tmp('gone-home-')
  process.env.AGENT_CHAT_HOME = home
  fs.writeFileSync(path.join(home, 'config.json'), '{"worktreeBudget": 12}')
  openPr = () => Promise.resolve(false)
  merged = () => Promise.resolve([])
  core = new BrokerCore(() => undefined, {
    events: new EventLog(path.join(home, 'events.db')),
    registry: new Registry<Conn>(),
  })
  stopAutoAttach = autoAttach(core)
  sup = new Supervisor(core, {
    surface: {
      platform: 'linux',
      spawn: () => ({ pid: 4242, unref: () => undefined, once: () => undefined }),
    },
    shepherdSkip: {
      activeRuns: () => Promise.resolve([]),
      hasOpenPr: () => openPr(),
      openPrBranches: async () => ((await openPr()) ? ['agent-chat/other'] : []),
      mergedPrs: (_root, branch) => merged(branch),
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

describe('a fixer whose parent PR was squash-merged and whose parent branch origin deleted', () => {
  const parentPr = (headSha: string) => async (branch: string) =>
    branch === 'agent-chat/parent' ? [{ number: 12, headSha }] : []

  async function mergedFixer(name = 'worker-s1') {
    const repo = repoWithOrigin()
    const { agent, head } = await parkedAgent(name, repo)
    publish(repo, `${branchOf(name)}:agent-chat/parent`)
    deleteOnOrigin(repo, 'agent-chat/parent')
    merged = parentPr(head)
    return { repo, agent, head }
  }

  it('is retired and its branch survives', async () => {
    const { repo, agent, head } = await mergedFixer()

    const out = await pass()

    expect(out.results).toEqual([{ name: 'worker-s1', ok: true }])
    expect(stateOf(agent)).toBe('retired')
    expect(tipOf(repo, 'worker-s1')).toBe(head)
  })

  // Kills: accepting any merged PR on the branch without the ancestor check.
  it('is kept when its branch has one later commit', async () => {
    const { repo, agent, head } = await mergedFixer()
    const later = git(['commit-tree', `${head}^{tree}`, '-p', head, '-m', 'later'], repo)
    git(['update-ref', `refs/heads/${branchOf('worker-s1')}`, later], repo)
    merged = () => Promise.resolve([{ number: 12, headSha: head }])

    const out = await pass()

    expect(out.plan[0]).toMatchObject({ action: 'skip', reason: expect.stringMatching(/not on/) })
    expect(stateOf(agent)).toBe('exited')
    expect(tipOf(repo, 'worker-s1')).toBe(later)
  })

  it('is kept when GitHub cannot be read', async () => {
    const { agent } = await mergedFixer()
    merged = () => Promise.reject(new Error('HTTP 502'))

    expect((await pass()).plan[0]).toMatchObject({ action: 'skip' })
    expect(stateOf(agent)).toBe('exited')
  })

  it('is kept when it is a reviewer', async () => {
    const { agent } = await mergedFixer('rv-worker')

    expect((await pass()).plan[0]).toMatchObject({ action: 'skip' })
    expect(stateOf(agent)).toBe('exited')
  })

  // Kills: a branch-keeping retire that trusts the plan's look at the commits.
  it('is kept when a commit lands between the plan and the retire', async () => {
    const { repo, agent, head } = await mergedFixer()
    const read = merged
    let reads = 0
    merged = async branch => {
      if (branch === branchOf('worker-s1') && ++reads === 2) {
        const later = git(['commit-tree', `${head}^{tree}`, '-p', head, '-m', 'later'], repo)
        git(['update-ref', `refs/heads/${branchOf('worker-s1')}`, later], repo)
        return []
      }
      return reads > 1 ? [] : read(branch)
    }

    const out = await pass()

    expect(out.plan[0]).toMatchObject({ action: 'retire' })
    expect(out.results[0]).toMatchObject({ ok: false, reason: expect.stringMatching(/not on/) })
    expect(stateOf(agent)).toBe('exited')
  })
})

describe('a pushed but unmerged branch with no tree', () => {
  it('is retired once origin dropped it, and its branch survives', async () => {
    const repo = repoWithOrigin()
    const { agent, head } = await parkedAgent('worker-a', repo)
    publish(repo, `${branchOf('worker-a')}:${branchOf('worker-a')}`)
    deleteOnOrigin(repo, branchOf('worker-a'))

    const out = await pass()

    expect(out.results).toEqual([{ name: 'worker-a', ok: true }])
    expect(stateOf(agent)).toBe('retired')
    expect(tipOf(repo, 'worker-a')).toBe(head)
  })
})

describe('a repo off GitHub', () => {
  async function pushedAgent(name: string) {
    const repo = repoWithOrigin()
    const { agent } = await parkedAgent(name, repo)
    publish(repo, `${branchOf(name)}:${branchOf(name)}`)
    return agent
  }

  it('retires a worker there', async () => {
    const agent = await pushedAgent('worker-a')
    openPr = () => Promise.reject(new NoPrHostError())

    expect((await pass()).results).toEqual([{ name: 'worker-a', ok: true }])
    expect(stateOf(agent)).toBe('retired')
  })

  it('still skips a worker with unpushed commits', async () => {
    await parkedAgent('worker-a', repoWithOrigin())
    openPr = () => Promise.reject(new NoPrHostError())

    expect((await pass()).plan[0]).toMatchObject({ action: 'skip', reason: expect.stringMatching(/not on/) })
  })

  it.each(['rv-worker', 'worker-review', 'worker-r2'])('skips the reviewer %s', async name => {
    const agent = await pushedAgent(name)
    openPr = () => Promise.reject(new NoPrHostError())

    expect((await pass()).plan[0]).toMatchObject({
      action: 'skip',
      reason: expect.stringMatching(/could not tell whether .* has an open PR/),
    })
    expect(stateOf(agent)).toBe('exited')
  })

  it('skips a worker when gh failed for any other reason', async () => {
    await pushedAgent('worker-a')
    openPr = () => Promise.reject(new Error('HTTP 502'))

    expect((await pass()).plan[0]).toMatchObject({ action: 'skip' })
  })
})

describe('isPlainWorker', () => {
  const agent = (over: Partial<AgentIdentity>): AgentIdentity =>
    ({ name: 'worker-a', profile: 'bd-implementer', origin: 'spawned', ...over }) as AgentIdentity
  const plain = (over: Partial<AgentIdentity>, role: string | undefined = 'worker'): boolean =>
    isPlainWorker({ role: () => role }, agent(over))

  it.each(['bd-implementer', 'implementer-lite', 'researcher', 'planner', 'explorer'])(
    'accepts the profile %s',
    profile => expect(plain({ profile })).toBe(true),
  )

  it.each<[string, Partial<AgentIdentity>]>([
    ['a reviewer profile', { profile: 'bd-reviewer' }],
    ['an adversary profile', { profile: 'opus-adversary' }],
    ['an unknown profile', { profile: 'peer' }],
    ['a reviewer role on a planner', { profile: 'bd-planner', workRole: 'reviewer' }],
    ['a shepherd review role', { workRole: 'shepherd-review' }],
    ['a reviewer name', { name: 'task-1-review-r2' }],
    ['an adopted session', { origin: 'adopted' }],
  ])('refuses %s', (_label, over) => expect(plain(over)).toBe(false))

  it('refuses a coordinator, whatever its profile is called', () => {
    expect(plain({ profile: 'planner-x' }, 'coordinator')).toBe(false)
  })

  it('refuses a row that records no role', () => {
    expect(isPlainWorker({ role: () => undefined }, agent({}))).toBe(false)
    expect(isPlainWorker({}, agent({}))).toBe(false)
  })
})
