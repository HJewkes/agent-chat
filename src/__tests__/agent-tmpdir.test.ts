import nodeFs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import type { AgentIdentity } from '../protocol.js'
import { agentEnv } from '../agents/agent-env.js'
import {
  agentTmpPath,
  diskTmpRoot,
  ensureAgentTmpDir,
  FAILED_RETRY_MS,
  realTmpFs,
  removeAgentTmpDir,
  removeOwnTmpDir,
  sweepAgentTmpDirs,
  type TmpFs,
  type TmpProcessTable,
  type TmpStat,
} from '../agents/agent-tmpdir.js'
import { SWEEP_GRACE_MS } from '../agents/orphan-reap.js'
import { agentTmpSweepRoots } from '../agents/orphan-sweep.js'

const UID = 1000

interface FakeNode {
  kind: 'dir' | 'file' | 'symlink'
  uid: number
  mode?: number
}

/** An in-memory fs keyed by absolute path; nothing touches the real /tmp. */
class FakeFs implements TmpFs {
  readonly removed: string[] = []
  readonly made: Array<[string, number]> = []
  /** Paths whose rm throws EACCES after removing nothing, as a 0555 subdir makes a real rm do. */
  readonly denied = new Set<string>()
  constructor(readonly nodes = new Map<string, FakeNode>([['/tmp', { kind: 'dir', uid: 0 }]])) {}

  add(path: string, kind: FakeNode['kind'] = 'dir', uid = UID): this {
    this.nodes.set(path, { kind, uid })
    return this
  }
  lstat(path: string): TmpStat | undefined {
    const node = this.nodes.get(path)
    if (node === undefined) return undefined
    return {
      uid: node.uid,
      isDirectory: () => node.kind === 'dir',
      isSymbolicLink: () => node.kind === 'symlink',
    }
  }
  readdir(path: string): string[] {
    return [...this.nodes.keys()]
      .filter(p => p.startsWith(`${path}/`) && !p.slice(path.length + 1).includes('/'))
      .map(p => p.slice(path.length + 1))
  }
  mkdir(path: string, mode: number, recursive = false): void {
    if (this.nodes.has(path) && recursive) return
    if (this.nodes.has(path)) throw Object.assign(new Error('exists'), { code: 'EEXIST' })
    this.made.push([path, mode])
    this.nodes.set(path, { kind: 'dir', uid: UID, mode })
  }
  chmod(path: string, mode: number): void {
    const node = this.nodes.get(path)
    if (node !== undefined) node.mode = mode
  }
  rm(path: string): void {
    if (this.denied.has(path)) {
      throw Object.assign(new Error(`EACCES: permission denied, rmdir '${path}/ro'`), { code: 'EACCES' })
    }
    this.removed.push(path)
    for (const p of [...this.nodes.keys()]) if (p === path || p.startsWith(`${path}/`)) this.nodes.delete(p)
  }
}

interface FakeProc {
  env?: Record<string, string>
  command?: string
  ppid?: number
  cwd?: string
  fds?: string[]
}

const procTable = (entries: Record<number, FakeProc>): TmpProcessTable => {
  const procs = new Map(Object.entries(entries).map(([pid, p]) => [Number(pid), p]))
  return {
    pids: () => [...procs.keys()],
    environ: pid => procs.get(pid)?.env,
    command: pid => procs.get(pid)?.command ?? '',
    parentOf: pid => procs.get(pid)?.ppid,
    isAlive: pid => procs.has(pid),
    cwd: pid => procs.get(pid)?.cwd,
    fds: pid => procs.get(pid)?.fds ?? [],
  }
}

const launch = (agentId: string, launcher: number) => ({
  AGENT_CHAT_AGENT_ID: agentId,
  AGENT_CHAT_NAME: 'worker',
  AGENT_CHAT_LAUNCHER_PID: String(launcher),
})

const DIR = '/tmp/ac-worker-4242'
const DISK_ROOT = '/home/example/.cache/agent-chat/tmp'
const DISK_DIR = `${DISK_ROOT}/ac-worker-4242`
const target = { name: 'worker', pid: 4242, agentIds: new Set(['a1']) }
const deps = (fs: FakeFs, table = procTable({})) => ({ fs, table, uid: UID, self: 1 })

describe('the per-agent tmp path', () => {
  it('is /tmp/ac-<name>-<pid>', () => {
    expect(agentTmpPath('worker', 4242)).toBe(DIR)
  })

  it('refuses a name that could leave /tmp or widen the match', () => {
    for (const name of [
      '',
      '.',
      '..',
      '../etc',
      'a/b',
      'a\\b',
      '*',
      'a b',
      'x\nb',
      '-lead',
      'a'.repeat(65),
    ]) {
      expect(agentTmpPath(name, 4242), JSON.stringify(name)).toBeUndefined()
    }
  })

  it('refuses a pid that is not a positive integer', () => {
    for (const pid of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(agentTmpPath('worker', pid), String(pid)).toBeUndefined()
    }
  })
})

describe('making the per-agent TMPDIR', () => {
  it('creates the dir 0700 on Linux', () => {
    const fs = new FakeFs()

    expect(ensureAgentTmpDir({ name: 'worker', pid: 4242, platform: 'linux', fs, uid: UID })).toBe(DIR)
    expect(fs.made).toEqual([[DIR, 0o700]])
  })

  it('makes nothing on macOS', () => {
    const fs = new FakeFs()

    expect(ensureAgentTmpDir({ name: 'worker', pid: 4242, platform: 'darwin', fs, uid: UID })).toBeUndefined()
    expect(fs.made).toEqual([])
  })

  it('reuses a leftover dir it owns and tightens it to 0700', () => {
    const fs = new FakeFs().add(DIR)

    expect(ensureAgentTmpDir({ name: 'worker', pid: 4242, platform: 'linux', fs, uid: UID })).toBe(DIR)
    expect(fs.nodes.get(DIR)?.mode).toBe(0o700)
  })

  it('will not adopt a planted symlink or another user’s dir', () => {
    const link = new FakeFs().add(DIR, 'symlink')
    const foreign = new FakeFs().add(DIR, 'dir', 0)

    expect(
      ensureAgentTmpDir({ name: 'worker', pid: 4242, platform: 'linux', fs: link, uid: UID }),
    ).toBeUndefined()
    expect(
      ensureAgentTmpDir({ name: 'worker', pid: 4242, platform: 'linux', fs: foreign, uid: UID }),
    ).toBeUndefined()
  })

  it('makes nothing for an invalid name', () => {
    const fs = new FakeFs()

    expect(ensureAgentTmpDir({ name: '../etc', pid: 4242, platform: 'linux', fs, uid: UID })).toBeUndefined()
    expect(fs.made).toEqual([])
  })
})

describe('a per-agent TMPDIR under the on-disk root (CC-1184)', () => {
  const request = (fs: FakeFs, root: string) =>
    ({ name: 'worker', pid: 4242, root, platform: 'linux', fs, uid: UID }) as const

  it('creates the root and then the dir, both 0700', () => {
    const fs = new FakeFs()

    expect(ensureAgentTmpDir(request(fs, DISK_ROOT))).toBe(DISK_DIR)
    expect(fs.made).toEqual([
      [DISK_ROOT, 0o700],
      [DISK_DIR, 0o700],
    ])
  })

  it('reuses an existing root it owns', () => {
    const fs = new FakeFs().add(DISK_ROOT)

    expect(ensureAgentTmpDir(request(fs, DISK_ROOT))).toBe(DISK_DIR)
    expect(fs.made).toEqual([[DISK_DIR, 0o700]])
  })

  it('will not use a root that is a symlink or another user’s', () => {
    expect(ensureAgentTmpDir(request(new FakeFs().add(DISK_ROOT, 'symlink'), DISK_ROOT))).toBeUndefined()
    expect(ensureAgentTmpDir(request(new FakeFs().add(DISK_ROOT, 'dir', 0), DISK_ROOT))).toBeUndefined()
  })

  it('refuses any other root without touching the fs', () => {
    for (const root of [
      '/etc',
      'home/example/.cache/agent-chat/tmp',
      '/home/example/../../etc/.cache/agent-chat/tmp',
      '/home/example/.cache/agent-chat/tmp/',
      '/home/example/.cache/other',
    ]) {
      const fs = new FakeFs()
      expect(ensureAgentTmpDir(request(fs, root)), root).toBeUndefined()
      expect(agentTmpPath('worker', 4242, root), root).toBeUndefined()
      expect(fs.made, root).toEqual([])
    }
  })

  it('removes exactly the disk dir at exit and leaves the /tmp one', () => {
    const fs = new FakeFs().add(DISK_ROOT).add(DISK_DIR).add(DIR)

    removeOwnTmpDir('worker', 'a1', 4242, { ...deps(fs), platform: 'linux', log: () => undefined }, DISK_ROOT)

    expect(fs.removed).toEqual([DISK_DIR])
    expect(fs.nodes.has(DIR)).toBe(true)
  })

  it('leaves the dir at exit when the disk root is a symlink (CC-1321)', () => {
    const fs = new FakeFs().add(DISK_ROOT, 'symlink').add(DISK_DIR)
    const events: Array<[string, Record<string, unknown>]> = []

    removeOwnTmpDir(
      'worker',
      'a1',
      4242,
      { ...deps(fs), platform: 'linux', log: (e, d) => events.push([e, d]) },
      DISK_ROOT,
    )

    expect(fs.removed).toEqual([])
    expect(events).toEqual([
      ['tmpdir_kept', { source: 'exit', agentId: 'a1', path: DISK_DIR, reason: 'root symlink' }],
    ])
  })
})

describe('a per-agent harness dir under the on-disk harness root (CC-1266)', () => {
  const HARNESS_ROOT = '/home/example/.cache/agent-chat/harness'
  const HARNESS_DIR = `${HARNESS_ROOT}/ac-worker-4242`
  const request = (fs: FakeFs, root: string) =>
    ({ name: 'worker', pid: 4242, root, platform: 'linux', fs, uid: UID }) as const

  it('builds the leaf under the harness root', () => {
    expect(agentTmpPath('worker', 4242, HARNESS_ROOT)).toBe(HARNESS_DIR)
  })

  it('creates the root and then the dir, both 0700', () => {
    const fs = new FakeFs()

    expect(ensureAgentTmpDir(request(fs, HARNESS_ROOT))).toBe(HARNESS_DIR)
    expect(fs.made).toEqual([
      [HARNESS_ROOT, 0o700],
      [HARNESS_DIR, 0o700],
    ])
  })

  it('refuses a root that only resembles the harness root', () => {
    for (const root of [`${HARNESS_ROOT}X`, `${HARNESS_ROOT}/../tmp`, `${HARNESS_ROOT}/`]) {
      const fs = new FakeFs()
      expect(ensureAgentTmpDir(request(fs, root)), root).toBeUndefined()
      expect(agentTmpPath('worker', 4242, root), root).toBeUndefined()
      expect(fs.made, root).toEqual([])
    }
  })
})

describe('agentEnv with an agent launch', () => {
  const linux = (fs: FakeFs) => ({ name: 'worker', pid: 4242, platform: 'linux' as const, fs, uid: UID })

  it('gives TMPDIR, TMP and TEMP the per-agent dir on Linux when the parent has /tmp', () => {
    const env = agentEnv({ HOME: '/home/example', TMPDIR: '/tmp' }, { agentTmp: linux(new FakeFs()) })

    expect([env.TMPDIR, env.TMP, env.TEMP]).toEqual([DIR, DIR, DIR])
  })

  it('gives the per-agent dir when the parent has no TMPDIR', () => {
    const env = agentEnv({ HOME: '/home/example' }, { agentTmp: linux(new FakeFs()), tmpDir: () => '/tmp' })

    expect(env.TMPDIR).toBe(DIR)
  })

  it('makes its own dir when the parent carries another agent’s, as a broker an agent started does', () => {
    const fs = new FakeFs()
    const parent = { TMPDIR: '/tmp/ac-lead-123', TMP: '/tmp/ac-lead-123', TEMP: '/tmp/ac-lead-123' }
    const env = agentEnv(parent, { agentTmp: linux(fs) })

    expect([env.TMPDIR, env.TMP, env.TEMP]).toEqual([DIR, DIR, DIR])
    expect(fs.made.filter(([dir]) => dir.startsWith('/tmp/'))).toEqual([[DIR, 0o700]])
  })

  it('never passes another agent’s dir on, even when its own cannot be made', () => {
    const parent = { TMPDIR: '/tmp/ac-lead-123', TMP: '/tmp/ac-lead-123' }
    const env = agentEnv(parent, { agentTmp: linux(new FakeFs().add(DIR, 'symlink')), tmpDir: () => '/tmp' })

    expect(env.TMPDIR).toBe('/tmp')
    expect(env.TMP).toBeUndefined()
  })

  it('drops another agent’s dir for an env with no launch of its own', () => {
    const env = agentEnv({ TMPDIR: '/tmp/ac-lead-123', TEMP: '/tmp/ac-lead-123' }, { tmpDir: () => '/tmp' })

    expect(env.TMPDIR).toBe('/tmp')
    expect(env.TEMP).toBeUndefined()
  })

  it('keeps a TMPDIR the parent pointed somewhere other than /tmp', () => {
    const fs = new FakeFs()
    const env = agentEnv(
      { HOME: '/home/example', TMPDIR: '/home/example/.cache/rounds' },
      { agentTmp: linux(fs) },
    )

    expect(env.TMPDIR).toBe('/home/example/.cache/rounds')
    expect(fs.made.filter(([dir]) => dir.startsWith('/tmp/'))).toEqual([])
  })

  it('keeps the macOS user temp dir', () => {
    const fs = new FakeFs()
    const env = agentEnv(
      { HOME: '/Users/example' },
      { agentTmp: { ...linux(fs), platform: 'darwin' }, tmpDir: () => '/var/folders/xx/T/' },
    )

    expect(env.TMPDIR).toBe('/var/folders/xx/T/')
    expect(env.TMP).toBeUndefined()
    expect(fs.made).toEqual([])
  })

  it('falls back to /tmp when the dir cannot be made', () => {
    const env = agentEnv({ TMPDIR: '/tmp' }, { agentTmp: linux(new FakeFs().add(DIR, 'symlink')) })

    expect(env.TMPDIR).toBe('/tmp')
  })
})

describe('agentEnv harness dir (CC-1266)', () => {
  const HOME = '/home/example'
  const HARNESS_DIR = `${HOME}/.cache/agent-chat/harness/ac-worker-4242`
  const linux = (fs: FakeFs, root?: string) =>
    ({
      name: 'worker',
      pid: 4242,
      platform: 'linux',
      fs,
      uid: UID,
      ...(root === undefined ? {} : { root }),
    }) as const
  const apart = (a: string | undefined, b: string | undefined): boolean =>
    a !== undefined && b !== undefined && a !== b && !a.startsWith(`${b}/`) && !b.startsWith(`${a}/`)

  it('puts the harness dir on disk, apart from a /tmp scratch dir', () => {
    const fs = new FakeFs()

    const env = agentEnv({ HOME, TMPDIR: '/tmp' }, { agentTmp: linux(fs) })

    expect(env.CLAUDE_CODE_TMPDIR).toBe(HARNESS_DIR)
    expect(env.TMPDIR).toBe(DIR)
    expect(apart(env.CLAUDE_CODE_TMPDIR, env.TMPDIR)).toBe(true)
    expect(fs.made).toContainEqual([HARNESS_DIR, 0o700])
  })

  it('keeps the harness dir apart from scratch on the disk root', () => {
    const env = agentEnv({ HOME, TMPDIR: '/tmp' }, { agentTmp: linux(new FakeFs(), diskTmpRoot(HOME)) })

    expect(env.TMPDIR).toBe(DISK_DIR)
    expect(env.CLAUDE_CODE_TMPDIR).toBe(HARNESS_DIR)
    expect(apart(env.CLAUDE_CODE_TMPDIR, env.TMPDIR)).toBe(true)
  })

  it('replaces another launch’s harness dir with its own', () => {
    const parent = { HOME, CLAUDE_CODE_TMPDIR: `${HOME}/.cache/agent-chat/harness/ac-lead-123` }

    const env = agentEnv(parent, { agentTmp: linux(new FakeFs()), tmpDir: () => '/tmp' })

    expect(env.CLAUDE_CODE_TMPDIR).toBe(HARNESS_DIR)
  })

  it('keeps an operator’s CLAUDE_CODE_TMPDIR and makes no harness dir', () => {
    const fs = new FakeFs()

    const env = agentEnv(
      { HOME, CLAUDE_CODE_TMPDIR: `${HOME}/cc` },
      { agentTmp: linux(fs), tmpDir: () => '/tmp' },
    )

    expect(env.CLAUDE_CODE_TMPDIR).toBe(`${HOME}/cc`)
    expect(fs.made.filter(([dir]) => dir.includes('/harness'))).toEqual([])
  })

  it('leaves it unset when the harness dir cannot be made, without touching TMPDIR', () => {
    const fs = new FakeFs().add(HARNESS_DIR, 'symlink')

    const env = agentEnv({ HOME, TMPDIR: '/tmp' }, { agentTmp: linux(fs) })

    expect(env.CLAUDE_CODE_TMPDIR).toBeUndefined()
    expect(env.TMPDIR).toBe(DIR)
  })

  it('leaves it unset off Linux or for an env with no launch', () => {
    const darwin = agentEnv(
      { HOME },
      { agentTmp: { ...linux(new FakeFs()), platform: 'darwin' }, tmpDir: () => '/x' },
    )
    const none = agentEnv({ HOME }, { tmpDir: () => '/tmp' })

    expect(darwin.CLAUDE_CODE_TMPDIR).toBeUndefined()
    expect(none.CLAUDE_CODE_TMPDIR).toBeUndefined()
  })
})

describe('removing a per-agent TMPDIR', () => {
  it('removes the dir and counts every inode in it', () => {
    const fs = new FakeFs()
      .add(DIR)
      .add(`${DIR}/a.txt`, 'file')
      .add(`${DIR}/sub`)
      .add(`${DIR}/sub/b.txt`, 'file')
      .add(`${DIR}/link`, 'symlink')

    expect(removeAgentTmpDir(target, deps(fs))).toEqual({ removed: true, path: DIR, inodes: 5 })
    expect(fs.removed).toEqual([DIR])
  })

  it('treats a missing dir as nothing to do', () => {
    const fs = new FakeFs()

    expect(removeAgentTmpDir(target, deps(fs))).toEqual({ removed: false, path: DIR, reason: 'missing' })
    expect(fs.removed).toEqual([])
  })

  it('refuses a symlink', () => {
    const fs = new FakeFs().add(DIR, 'symlink')

    expect(removeAgentTmpDir(target, deps(fs))).toMatchObject({ removed: false, reason: 'symlink' })
    expect(fs.removed).toEqual([])
  })

  it('refuses something that is not a directory', () => {
    const fs = new FakeFs().add(DIR, 'file')

    expect(removeAgentTmpDir(target, deps(fs))).toMatchObject({ removed: false, reason: 'not a directory' })
    expect(fs.removed).toEqual([])
  })

  it('refuses a dir another user owns', () => {
    const fs = new FakeFs().add(DIR, 'dir', 0)

    expect(removeAgentTmpDir(target, deps(fs))).toMatchObject({ removed: false, reason: 'owned by uid 0' })
    expect(fs.removed).toEqual([])
  })

  it('refuses an invalid name or pid without looking at the fs', () => {
    const fs = new FakeFs().add('/etc')

    expect(removeAgentTmpDir({ ...target, name: '../../etc' }, deps(fs))).toMatchObject({
      removed: false,
      reason: 'invalid name or pid',
    })
    expect(removeAgentTmpDir({ ...target, pid: 0 }, deps(fs))).toMatchObject({ removed: false })
    expect(fs.removed).toEqual([])
  })

  it('keeps the dir while a live process has its cwd inside it', () => {
    const fs = new FakeFs().add(DIR).add(`${DIR}/work`)
    const table = procTable({ 900: { cwd: `${DIR}/work` } })

    expect(removeAgentTmpDir(target, deps(fs, table))).toMatchObject({
      removed: false,
      reason: 'in use by pid 900',
    })
    expect(fs.removed).toEqual([])
  })

  it('keeps the dir while a live process holds an open fd inside it', () => {
    const fs = new FakeFs().add(DIR)
    const table = procTable({ 901: { cwd: '/home/example', fds: ['/dev/null', `${DIR}/log (deleted)`] } })

    expect(removeAgentTmpDir(target, deps(fs, table))).toMatchObject({
      removed: false,
      reason: 'in use by pid 901',
    })
    expect(fs.removed).toEqual([])
  })

  it('does not mistake a sibling dir sharing the prefix for the agent’s own', () => {
    const fs = new FakeFs().add(DIR)
    const table = procTable({ 902: { cwd: `${DIR}5` } })

    expect(removeAgentTmpDir(target, deps(fs, table))).toMatchObject({ removed: true })
  })

  it('keeps the dir while a process of that launch is still alive', () => {
    const fs = new FakeFs().add(DIR)
    const table = procTable({ 903: { env: launch('a1', 4242), cwd: '/home/example' } })

    expect(removeAgentTmpDir(target, deps(fs, table))).toMatchObject({
      removed: false,
      reason: 'launch process 903 alive',
    })
  })

  it('ignores its own process and ancestors when judging liveness', () => {
    const fs = new FakeFs().add(DIR)
    const table = procTable({ 4242: { env: launch('a1', 4242), cwd: '/home/example', ppid: 1 } })

    expect(removeAgentTmpDir(target, { ...deps(fs, table), self: 4242 })).toMatchObject({ removed: true })
  })
})

describe('removing a per-agent TMPDIR under an unsafe disk root (CC-1321)', () => {
  const rootTarget = { ...target, root: DISK_ROOT }

  it('refuses to remove through a symlinked disk root', () => {
    const fs = new FakeFs().add(DISK_ROOT, 'symlink').add(DISK_DIR)

    expect(removeAgentTmpDir(rootTarget, deps(fs))).toEqual({
      removed: false,
      path: DISK_DIR,
      reason: 'root symlink',
    })
    expect(fs.removed).toEqual([])
  })

  it('refuses to remove under a disk root another user owns', () => {
    const fs = new FakeFs().add(DISK_ROOT, 'dir', 0).add(DISK_DIR)

    expect(removeAgentTmpDir(rootTarget, deps(fs))).toMatchObject({
      removed: false,
      reason: 'root owned by uid 0',
    })
    expect(fs.removed).toEqual([])
  })

  it('refuses to remove under a disk root that is not a directory', () => {
    const fs = new FakeFs().add(DISK_ROOT, 'file').add(DISK_DIR)

    expect(removeAgentTmpDir(rootTarget, deps(fs))).toMatchObject({
      removed: false,
      reason: 'root not a directory',
    })
    expect(fs.removed).toEqual([])
  })

  it('treats a missing disk root as nothing to do', () => {
    const fs = new FakeFs()

    expect(removeAgentTmpDir(rootTarget, deps(fs))).toEqual({
      removed: false,
      path: DISK_DIR,
      reason: 'missing',
    })
  })

  it('still removes under /tmp, whose owner is root', () => {
    const fs = new FakeFs().add(DIR)

    expect(removeAgentTmpDir(target, deps(fs))).toMatchObject({ removed: true, path: DIR })
  })

  it('removes under an own disk root', () => {
    const fs = new FakeFs().add(DISK_ROOT).add(DISK_DIR)

    expect(removeAgentTmpDir(rootTarget, deps(fs))).toMatchObject({ removed: true, path: DISK_DIR })
    expect(fs.removed).toEqual([DISK_DIR])
  })
})

describe('removing the TMPDIR at run-agent exit', () => {
  it('removes the launch’s own dir and logs the inode count', () => {
    const fs = new FakeFs().add(DIR).add(`${DIR}/x`, 'file')
    const events: Array<[string, Record<string, unknown>]> = []

    removeOwnTmpDir('worker', 'a1', 4242, {
      ...deps(fs),
      self: 4242,
      platform: 'linux',
      log: (e, d) => events.push([e, d]),
    })

    expect(events).toEqual([['tmpdir_removed', { source: 'exit', agentId: 'a1', path: DIR, inodes: 2 }]])
  })

  it('logs why it kept the dir', () => {
    const fs = new FakeFs().add(DIR)
    const events: Array<[string, Record<string, unknown>]> = []

    removeOwnTmpDir('worker', 'a1', 4242, {
      ...deps(fs, procTable({ 77: { env: launch('a1', 4242) } })),
      self: 4242,
      platform: 'linux',
      log: (e, d) => events.push([e, d]),
    })

    expect(events).toEqual([
      ['tmpdir_kept', { source: 'exit', agentId: 'a1', path: DIR, reason: 'launch process 77 alive' }],
    ])
    expect(fs.removed).toEqual([])
  })

  it('does nothing off Linux', () => {
    const fs = new FakeFs().add(DIR)
    const events: unknown[] = []

    removeOwnTmpDir('worker', 'a1', 4242, { ...deps(fs), platform: 'darwin', log: e => events.push(e) })

    expect(fs.removed).toEqual([])
    expect(events).toEqual([])
  })

  it('logs a failed removal with its error code instead of throwing out of the exit handler', () => {
    const fs = new FakeFs().add(DIR)
    fs.denied.add(DIR)
    const events: Array<[string, Record<string, unknown>]> = []
    const exitCode = process.exitCode
    process.exitCode = 3

    try {
      expect(() =>
        removeOwnTmpDir('worker', 'a1', 4242, {
          ...deps(fs),
          self: 4242,
          platform: 'linux',
          log: (e, d) => events.push([e, d]),
        }),
      ).not.toThrow()
      expect(process.exitCode).toBe(3)
    } finally {
      process.exitCode = exitCode
    }
    expect(events).toEqual([
      [
        'tmpdir_remove_failed',
        expect.objectContaining({ source: 'exit', agentId: 'a1', path: DIR, code: 'EACCES' }),
      ],
    ])
  })
})

describe('a real removal of a tree with a read-only subdir', () => {
  it('unlocks the subdir so the tmpdir is removed rather than left behind', () => {
    if (process.getuid?.() === 0) return
    const root = nodeFs.mkdtempSync(path.join(os.tmpdir(), 'cc1707-rm-'))
    const readOnly = path.join(root, 'tree', 'ro')
    nodeFs.mkdirSync(readOnly, { recursive: true })
    nodeFs.writeFileSync(path.join(readOnly, 'f'), '')
    nodeFs.chmodSync(readOnly, 0o555)

    try {
      realTmpFs.rm(path.join(root, 'tree'))

      expect(nodeFs.existsSync(path.join(root, 'tree'))).toBe(false)
    } finally {
      nodeFs.rmSync(root, { recursive: true, force: true })
    }
  })
})

const row = (agentId: string, name: string, state: AgentIdentity['state'], exitedAt = 0): AgentIdentity =>
  ({ agentId, name, state, exitedAt, lastEventAt: exitedAt }) as AgentIdentity

describe('sweeping per-agent TMPDIRs of finished agents', () => {
  const now = SWEEP_GRACE_MS + 1
  const run = async (fs: FakeFs, roster: AgentIdentity[], table = procTable({})) => {
    const events: Array<[string, Record<string, unknown>]> = []
    await sweepAgentTmpDirs({
      roster: () => roster,
      now: () => now,
      ...deps(fs, table),
      log: (e, d) => events.push([e, d]),
    })
    return events
  }

  it('removes the dirs of an exited agent and logs each', async () => {
    const fs = new FakeFs()
      .add('/tmp/ac-worker-11')
      .add('/tmp/ac-worker-12')
      .add('/tmp/ac-worker-12/f', 'file')

    const events = await run(fs, [row('a1', 'worker', 'exited')])

    expect(fs.removed.sort()).toEqual(['/tmp/ac-worker-11', '/tmp/ac-worker-12'])
    expect(events).toContainEqual([
      'tmpdir_removed',
      { source: 'sweep', agentId: 'a1', path: '/tmp/ac-worker-12', inodes: 2 },
    ])
  })

  it('leaves every entry that is not exactly ac-<finished name>-<pid>', async () => {
    const fs = new FakeFs()
      .add('/tmp/ac-worker-abc')
      .add('/tmp/ac-worker-')
      .add('/tmp/ac-worker-0')
      .add('/tmp/ac-other-11')
      .add('/tmp/ac-worker')
      .add('/tmp/review-500-abc')
      .add('/tmp/worker-11')

    await run(fs, [row('a1', 'worker', 'exited')])

    expect(fs.removed).toEqual([])
  })

  it('leaves a name that also has a live row', async () => {
    const fs = new FakeFs().add('/tmp/ac-worker-11')

    await run(fs, [row('a1', 'worker', 'exited'), row('a2', 'worker', 'live')])

    expect(fs.removed).toEqual([])
  })

  it('leaves an agent still inside the sweep grace', async () => {
    const fs = new FakeFs().add('/tmp/ac-worker-11')

    await run(fs, [row('a1', 'worker', 'exited', now)])

    expect(fs.removed).toEqual([])
  })

  it('leaves a dir whose launcher is still a live run-agent of that agent', async () => {
    const fs = new FakeFs().add('/tmp/ac-worker-11')

    await run(
      fs,
      [row('a1', 'worker', 'retired')],
      procTable({ 11: { command: 'node agent-chat run-agent a1' } }),
    )

    expect(fs.removed).toEqual([])
  })

  it('refuses a symlink and reports it once, not every sweep', async () => {
    const fs = new FakeFs().add('/tmp/ac-worker-11', 'symlink')
    const roster = [row('a1', 'worker', 'exited')]
    const events: string[] = []
    const sweep = {
      roster: () => roster,
      now: () => now,
      ...deps(fs),
      log: (e: string) => events.push(e),
      announced: new Set<string>(),
    }

    await sweepAgentTmpDirs(sweep)
    await sweepAgentTmpDirs(sweep)

    expect(fs.removed).toEqual([])
    expect(events).toEqual(['tmpdir_kept'])
  })

  it('logs a failed removal once and still removes the entries after it', async () => {
    const fs = new FakeFs().add('/tmp/ac-worker-11').add('/tmp/ac-worker-12')
    fs.denied.add('/tmp/ac-worker-11')
    const events: Array<[string, Record<string, unknown>]> = []
    const sweep = {
      roster: () => [row('a1', 'worker', 'exited')],
      now: () => now,
      ...deps(fs),
      log: (e: string, d: Record<string, unknown>) => events.push([e, d]),
      announced: new Set<string>(),
    }

    await sweepAgentTmpDirs(sweep)
    fs.add('/tmp/ac-worker-13')
    await sweepAgentTmpDirs(sweep)

    expect(fs.removed).toEqual(['/tmp/ac-worker-12', '/tmp/ac-worker-13'])
    expect(events.filter(([e]) => e === 'tmpdir_remove_failed')).toEqual([
      [
        'tmpdir_remove_failed',
        expect.objectContaining({
          source: 'sweep',
          agentId: 'a1',
          path: '/tmp/ac-worker-11',
          code: 'EACCES',
        }),
      ],
    ])
  })

  it('does not walk a dir it failed to remove again on the next pass, until the retry is due (CC-1699)', async () => {
    const fs = new FakeFs()
      .add('/tmp/ac-worker-11')
      .add('/tmp/ac-worker-11/ro')
      .add('/tmp/ac-worker-11/ro/f', 'file')
    fs.denied.add('/tmp/ac-worker-11')
    const walked: string[] = []
    const lstat = fs.lstat.bind(fs)
    fs.lstat = (p: string) => {
      if (p.startsWith('/tmp/ac-worker-11')) walked.push(p)
      return lstat(p)
    }
    let clock = now
    const sweep = {
      roster: () => [row('a1', 'worker', 'exited')],
      ...deps(fs),
      now: () => clock,
      log: () => undefined,
      announced: new Set<string>(),
      failed: new Map<string, number>(),
    }

    await sweepAgentTmpDirs(sweep)
    const firstPass = walked.length
    clock += 60_000
    await sweepAgentTmpDirs(sweep)
    const secondPass = walked.length - firstPass
    clock += FAILED_RETRY_MS
    await sweepAgentTmpDirs(sweep)

    expect(firstPass).toBeGreaterThan(0)
    expect(secondPass).toBe(0)
    expect(walked.length).toBeGreaterThan(firstPass)
  })

  it('starts no further dir once a pass has spent its budget, and the next pass removes the rest (CC-1699)', async () => {
    const fs = new FakeFs().add('/tmp/ac-worker-11').add('/tmp/ac-worker-12').add('/tmp/ac-worker-13')
    let clock = now
    const rm = fs.rm.bind(fs)
    fs.rm = (p: string) => {
      clock += 1_500
      rm(p)
    }
    const sweep = {
      roster: () => [row('a1', 'worker', 'exited')],
      ...deps(fs),
      now: () => clock,
      log: () => undefined,
      budgetMs: 2_000,
    }

    await sweepAgentTmpDirs(sweep)
    const firstPass = [...fs.removed]
    await sweepAgentTmpDirs(sweep)

    expect(firstPass).toEqual(['/tmp/ac-worker-11', '/tmp/ac-worker-12'])
    expect(fs.removed).toEqual(['/tmp/ac-worker-11', '/tmp/ac-worker-12', '/tmp/ac-worker-13'])
  })

  it('reads each process at most once in a pass however many dirs it checks (CC-1447)', async () => {
    const fs = new FakeFs()
    for (let pid = 11; pid < 61; pid++) fs.add(`/tmp/ac-worker-${pid}`)
    const procs: Record<number, FakeProc> = {}
    for (let pid = 1000; pid < 1100; pid++) procs[pid] = { env: {}, cwd: '/home/example', fds: ['/dev/null'] }
    const reads = new Map<string, number>()
    const counted = (table: TmpProcessTable): TmpProcessTable => {
      const count =
        <A extends unknown[], R>(name: string, read: (...args: A) => R) =>
        (...args: A): R => {
          const key = `${name}:${String(args[0])}`
          reads.set(key, (reads.get(key) ?? 0) + 1)
          return read(...args)
        }
      return {
        pids: count('pids', table.pids),
        environ: count('environ', table.environ),
        command: count('command', table.command),
        parentOf: count('parentOf', table.parentOf),
        isAlive: count('isAlive', table.isAlive),
        cwd: count('cwd', table.cwd),
        fds: count('fds', table.fds),
      }
    }

    await run(fs, [row('a1', 'worker', 'exited')], counted(procTable(procs)))

    expect(fs.removed).toHaveLength(50)
    expect(Math.max(...reads.values())).toBe(1)
  })

  it('reads the table afresh on the next pass, so a dir freed meanwhile goes', async () => {
    const fs = new FakeFs().add('/tmp/ac-worker-11')
    const procs = new Map<number, FakeProc>([[500, { cwd: '/tmp/ac-worker-11' }]])
    const table = procTable({})
    const live: TmpProcessTable = {
      ...table,
      pids: () => [...procs.keys()],
      isAlive: pid => procs.has(pid),
      cwd: pid => procs.get(pid)?.cwd,
    }
    const sweep = {
      roster: () => [row('a1', 'worker', 'exited')],
      now: () => now,
      ...deps(fs, live),
      log: () => undefined,
    }

    await sweepAgentTmpDirs(sweep)
    procs.delete(500)
    await sweepAgentTmpDirs(sweep)

    expect(fs.removed).toEqual(['/tmp/ac-worker-11'])
  })

  it('removes a finished agent’s dir under each root it is given', async () => {
    const fs = new FakeFs().add('/tmp/ac-worker-11').add(DISK_ROOT).add(`${DISK_ROOT}/ac-worker-12`)
    const events: Array<[string, Record<string, unknown>]> = []

    await sweepAgentTmpDirs({
      roster: () => [row('a1', 'worker', 'exited')],
      now: () => now,
      ...deps(fs),
      log: (e, d) => events.push([e, d]),
      roots: ['/tmp', DISK_ROOT],
    })

    expect(fs.removed.sort()).toEqual([`${DISK_ROOT}/ac-worker-12`, '/tmp/ac-worker-11'])
  })

  it('does not sweep through a symlinked disk root (CC-1321)', async () => {
    const fs = new FakeFs().add(DISK_ROOT, 'symlink').add(`${DISK_ROOT}/ac-worker-12`)
    const events: Array<[string, Record<string, unknown>]> = []

    await sweepAgentTmpDirs({
      roster: () => [row('a1', 'worker', 'exited')],
      now: () => now,
      ...deps(fs),
      log: (e, d) => events.push([e, d]),
      roots: [DISK_ROOT],
    })

    expect(fs.removed).toEqual([])
    expect(events).toContainEqual([
      'tmpdir_kept',
      expect.objectContaining({ source: 'sweep', reason: 'root symlink' }),
    ])
  })

  it('removes a finished implementer’s leftover dir under the disk root (CC-1264)', async () => {
    const dir = `${DISK_ROOT}/ac-seat-a-impl-4242`
    const fs = new FakeFs().add(DISK_ROOT).add(dir)
    const events: Array<[string, Record<string, unknown>]> = []

    await sweepAgentTmpDirs({
      roster: () => [row('a1', 'seat-a-impl', 'exited')],
      now: () => now,
      ...deps(fs),
      log: (e, d) => events.push([e, d]),
      roots: agentTmpSweepRoots('/home/example'),
    })

    expect(fs.removed).toEqual([dir])
    expect(events).toContainEqual(['tmpdir_removed', expect.objectContaining({ source: 'sweep', path: dir })])
  })

  it('removes a finished agent’s harness dir and keeps a live agent’s (CC-1266)', async () => {
    const harness = '/home/example/.cache/agent-chat/harness'
    const fs = new FakeFs().add(harness).add(`${harness}/ac-worker-4242`).add(`${harness}/ac-lead-77`)

    await sweepAgentTmpDirs({
      roster: () => [row('a1', 'worker', 'exited'), row('a2', 'lead', 'live')],
      now: () => now,
      ...deps(fs),
      log: () => undefined,
      roots: agentTmpSweepRoots('/home/example'),
    })

    expect(fs.removed).toEqual([`${harness}/ac-worker-4242`])
    expect(fs.nodes.has(`${harness}/ac-lead-77`)).toBe(true)
  })

  it('skips a root that does not exist', async () => {
    const fs = new FakeFs().add('/tmp/ac-worker-11')

    await sweepAgentTmpDirs({
      roster: () => [row('a1', 'worker', 'exited')],
      now: () => now,
      ...deps(fs),
      log: () => undefined,
      roots: [DISK_ROOT, '/tmp'],
    })

    expect(fs.removed).toEqual(['/tmp/ac-worker-11'])
  })

  it('does nothing when no agent is finished', async () => {
    const fs = new FakeFs().add('/tmp/ac-worker-11')

    expect(await run(fs, [row('a1', 'worker', 'live')])).toEqual([])
    expect(fs.removed).toEqual([])
  })
})

describe('sweeping a real read-only tree (CC-1702)', () => {
  const sweepReal = (home: string, now: () => number = () => SWEEP_GRACE_MS + 1) =>
    sweepAgentTmpDirs({
      roster: () => [row('a1', 'worker', 'exited')],
      now,
      fs: realTmpFs,
      table: procTable({}),
      uid: process.getuid?.() ?? -1,
      self: process.pid,
      log: () => undefined,
      roots: [diskTmpRoot(home)],
    })

  const makeHome = () => {
    const home = nodeFs.mkdtempSync(path.join(os.tmpdir(), 'cc1702-'))
    nodeFs.mkdirSync(diskTmpRoot(home), { recursive: true, mode: 0o700 })
    return home
  }

  it('removes a tree with a 0555 dir and a 0444 file, and does not follow a symlink out of the root', async () => {
    if (process.getuid?.() === 0) return
    const home = makeHome()
    const outside = path.join(home, 'outside')
    nodeFs.mkdirSync(outside)
    nodeFs.writeFileSync(path.join(outside, 'keep'), 'x')
    nodeFs.chmodSync(outside, 0o555)
    const dir = path.join(diskTmpRoot(home), 'ac-worker-11')
    const readOnly = path.join(dir, 'pkg', 'mod')
    nodeFs.mkdirSync(readOnly, { recursive: true })
    nodeFs.writeFileSync(path.join(readOnly, 'f.go'), 'package x')
    nodeFs.chmodSync(path.join(readOnly, 'f.go'), 0o444)
    nodeFs.symlinkSync(outside, path.join(readOnly, 'link'))
    nodeFs.chmodSync(readOnly, 0o555)
    nodeFs.chmodSync(path.join(dir, 'pkg'), 0o555)

    try {
      await sweepReal(home)

      expect(nodeFs.existsSync(dir)).toBe(false)
      expect(nodeFs.readFileSync(path.join(outside, 'keep'), 'utf8')).toBe('x')
      expect(nodeFs.statSync(outside).mode & 0o777).toBe(0o555)
    } finally {
      nodeFs.chmodSync(outside, 0o755)
      nodeFs.rmSync(home, { recursive: true, force: true })
    }
  })

  it('removes a tree larger than one pass’s budget over several passes, logging each partial pass', async () => {
    if (process.getuid?.() === 0) return
    const home = makeHome()
    const dir = path.join(diskTmpRoot(home), 'ac-worker-11')
    for (let i = 0; i < 6; i++) {
      const sub = path.join(dir, `d${i}`)
      nodeFs.mkdirSync(sub, { recursive: true })
      for (let f = 0; f < 5; f++) nodeFs.writeFileSync(path.join(sub, `f${f}`), '')
      nodeFs.chmodSync(sub, 0o555)
    }

    try {
      let clock = SWEEP_GRACE_MS + 1
      const events: string[] = []
      const pass = () =>
        sweepAgentTmpDirs({
          roster: () => [row('a1', 'worker', 'exited')],
          now: () => clock++,
          fs: realTmpFs,
          table: procTable({}),
          uid: process.getuid?.() ?? -1,
          self: process.pid,
          log: e => events.push(e),
          roots: [diskTmpRoot(home)],
          budgetMs: 12,
        })

      await pass()
      expect(nodeFs.existsSync(dir)).toBe(true)
      for (let i = 0; i < 20 && nodeFs.existsSync(dir); i++) await pass()

      expect(nodeFs.existsSync(dir)).toBe(false)
      expect(events).toContain('tmpdir_sweep_partial')
      expect(events).toContain('tmpdir_removed')
    } finally {
      nodeFs.rmSync(home, { recursive: true, force: true })
    }
  })
})

describe('reclaiming a path that is no longer a directory (CC-1708)', () => {
  const reclaim = (target: string) => realTmpFs.reclaimTree!(target, { now: () => 0, deadline: 1 })
  const inTemp = async (body: (root: string) => Promise<void>) => {
    const root = nodeFs.mkdtempSync(path.join(os.tmpdir(), 'cc1708-'))
    try {
      await body(root)
    } finally {
      nodeFs.rmSync(root, { recursive: true, force: true })
    }
  }

  it('unlinks a symlink to a directory and leaves the target’s mode and files alone', () =>
    inTemp(async root => {
      const outside = path.join(root, 'outside')
      const link = path.join(root, 'link')
      nodeFs.mkdirSync(outside)
      nodeFs.writeFileSync(path.join(outside, 'keep'), 'x')
      nodeFs.chmodSync(outside, 0o500)
      nodeFs.symlinkSync(outside, link)

      try {
        const result = await reclaim(link)

        expect(result).toEqual({ complete: true, inodes: 1 })
        expect(() => nodeFs.lstatSync(link)).toThrow('ENOENT')
        expect(nodeFs.statSync(outside).mode & 0o777).toBe(0o500)
        expect(nodeFs.readFileSync(path.join(outside, 'keep'), 'utf8')).toBe('x')
      } finally {
        nodeFs.chmodSync(outside, 0o700)
      }
    }))

  it('unlinks a symlink to a file and keeps the file', () =>
    inTemp(async root => {
      const file = path.join(root, 'file')
      const link = path.join(root, 'link')
      nodeFs.writeFileSync(file, 'x', { mode: 0o400 })
      nodeFs.symlinkSync(file, link)

      const result = await reclaim(link)

      expect(result).toEqual({ complete: true, inodes: 1 })
      expect(() => nodeFs.lstatSync(link)).toThrow('ENOENT')
      expect(nodeFs.statSync(file).mode & 0o777).toBe(0o400)
      expect(nodeFs.readFileSync(file, 'utf8')).toBe('x')
    }))

  it('still reclaims an ordinary tree', () =>
    inTemp(async root => {
      const tree = path.join(root, 'tree')
      nodeFs.mkdirSync(path.join(tree, 'sub'), { recursive: true })
      nodeFs.writeFileSync(path.join(tree, 'sub', 'f'), 'x')

      const result = await reclaim(tree)

      expect(result.complete).toBe(true)
      expect(nodeFs.existsSync(tree)).toBe(false)
    }))
})
