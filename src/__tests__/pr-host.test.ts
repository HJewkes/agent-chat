import { describe, expect, it } from 'vitest'
import { NoPrHostError, type Exec } from '../agents/isolation/pr-host.js'
import { openPrReads, withoutPrHost } from '../agents/isolation/shepherd-skip.js'

/** CC-1758: a repo with no GitHub remote cannot hold an open PR; anything less certain still rejects. */

const NO_HOST =
  'none of the git remotes configured for this repository point to a known GitHub host. To tell gh about a new GitHub host, please use `gh auth login`'

const failure = (stderr: string): Error => Object.assign(new Error('Command failed: gh pr list'), { stderr })

interface Repo {
  /** Remote URLs as configured, and as `insteadOf` rewrites them when that differs. */
  configured: string[]
  effective?: string[]
  /** SSH config aliases; any other host resolves to itself. */
  aliases?: Record<string, string>
  /** Remotes of a local origin; absent means the path cannot be read. */
  localRemotes?: string
  gh?: string | Error
}

const execFor =
  ({ configured, effective = configured, aliases = {}, localRemotes, gh = failure(NO_HOST) }: Repo): Exec =>
  async (bin, args, cwd) => {
    if (bin === 'gh') {
      if (gh instanceof Error) throw gh
      return gh
    }
    if (bin === 'ssh') return `user git\nhostname ${aliases[args[1]!] ?? args[1]}\nport 22\n`
    if (cwd === '/srv/origin.git') {
      if (localRemotes === undefined) throw new Error('not a git repository')
      return args[0] === 'remote' ? localRemotes : '.\n'
    }
    if (args[0] === 'config') return configured.map(url => `remote.origin.url ${url}\n`).join('')
    if (args[1] === 'get-url') return `${effective[0]}\n`
    return effective.map(url => `origin\t${url} (fetch)\norigin\t${url} (push)\n`).join('')
  }

const hasOpenPr = (repo: Repo): Promise<boolean> => openPrReads(execFor(repo)).hasOpenPr('/repo', 'topic')

describe('open-PR reads in a repo off GitHub', () => {
  it.each<[string, Repo]>([
    ['an https host', { configured: ['https://gitlab.example.com/a/b.git'] }],
    ['an scp-style host', { configured: ['git@gitlab.example.com:a/b.git'] }],
    ['an ssh URL with a port', { configured: ['ssh://git@gitlab.example.com:2222/a/b.git'] }],
    ['an alias of another host', { configured: ['work:a/b.git'], aliases: { work: 'gitlab.example.com' } }],
    ['a local bare repo with no remotes', { configured: ['/srv/origin.git'], localRemotes: '' }],
  ])('reports no PR host for %s', async (_label, repo) => {
    await expect(hasOpenPr(repo)).rejects.toBeInstanceOf(NoPrHostError)
    await expect(openPrReads(execFor(repo)).openPrBranches('/repo')).rejects.toBeInstanceOf(NoPrHostError)
  })

  it.each<[string, Repo]>([
    ['an alias of GitHub', { configured: ['work:a/b.git'], aliases: { work: 'github.com' } }],
    ['an unknown alias', { configured: ['work:a/b.git'] }],
    ['an address', { configured: ['git@192.0.2.7:a/b.git'] }],
    ['a GitHub Enterprise host', { configured: ['https://github.example.com/a/b.git'] }],
    ['a second remote on GitHub', { configured: ['https://gitlab.example.com/a', 'https://github.com/a/b'] }],
    [
      'a GitHub URL rewritten to a mirror',
      { configured: ['https://github.com/a/b'], effective: ['https://mirror.example.com/a/b'] },
    ],
    ['a local mirror with remotes of its own', { configured: ['/srv/origin.git'], localRemotes: 'up\n' }],
    ['a local origin that cannot be read', { configured: ['/srv/origin.git'] }],
    ['a relative path', { configured: ['../origin.git'] }],
    ['another gh failure', { configured: ['https://gitlab.example.com/a'], gh: failure('HTTP 502') }],
  ])('still cannot tell for %s', async (_label, repo) => {
    const err: unknown = await hasOpenPr(repo).catch((e: unknown) => e)

    expect(err).toBeInstanceOf(Error)
    expect(err).not.toBeInstanceOf(NoPrHostError)
  })

  it("takes gh's answer whenever it gives one", async () => {
    const configured = ['https://git.example.com/a/b']

    expect(await hasOpenPr({ configured, gh: '[{"number":4}]' })).toBe(true)
    expect(await hasOpenPr({ configured, gh: '[]' })).toBe(false)
  })
})

describe('withoutPrHost', () => {
  const port = (err: Error) =>
    withoutPrHost({
      activeRuns: () => Promise.resolve([]),
      hasOpenPr: () => Promise.reject(err),
      openPrBranches: () => Promise.reject(err),
    })

  it('reads no PR host as no open PR', async () => {
    expect(await port(new NoPrHostError()).hasOpenPr('/repo', 'topic')).toBe(false)
    expect(await port(new NoPrHostError()).openPrBranches?.('/repo')).toEqual([])
  })

  it('still rejects on any other failure', async () => {
    await expect(port(new Error('HTTP 502')).hasOpenPr('/repo', 'topic')).rejects.toThrow('HTTP 502')
    await expect(port(new Error('HTTP 502')).openPrBranches?.('/repo')).rejects.toThrow('HTTP 502')
  })
})
