import { spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  FootprintSampler,
  footprintMeta,
  footprintTargets,
  ownTmpDir,
  parseFootprintMeta,
  parseProcStat,
  pooledTextReader,
  PROC_READ_BYTES,
  procFootprintProbe,
  TMP_SAMPLE_EVERY,
  type FootprintProbe,
  type ProcSample,
} from '../agents/agent-footprint.js'
import type { AgentIdentity } from '../protocol.js'

interface FakeProc {
  ticks?: number
  rssKb?: number
  start?: number
  children?: number[]
}

function fakeProbe(
  procs: Map<number, FakeProc>,
  files: { dir?: string; count?: number } = {},
): FootprintProbe & { reads: number[] } {
  const reads: number[] = []
  return {
    reads,
    stat: async pid => {
      reads.push(pid)
      const proc = procs.get(pid)
      if (proc === undefined) return undefined
      const { ticks = 0, rssKb = 0, start = 1 } = proc
      return { ppid: 1, cpuTicks: ticks, rssKb, startTicks: start } satisfies ProcSample
    },
    children: async pid => procs.get(pid)?.children ?? [],
    tmpDir: async () => files.dir,
    countFiles: async () => files.count,
  }
}

const target = { agentId: 'a1', rootPids: [10] }

describe('reading /proc', () => {
  it('parses stat past a comm holding spaces and parentheses', () => {
    const rest = Array.from({ length: 49 }, (_, i) => i + 4).join(' ')

    expect(parseProcStat(`123 (a) b (c)) S ${rest}`)).toEqual({
      ppid: 4,
      cpuTicks: 14 + 15 + 16 + 17,
      rssKb: 24 * 4,
      startTicks: 22,
    })
  })

  it('reads garbage as no sample', () => {
    expect(parseProcStat('not a stat line')).toBeUndefined()
  })

  it('charges only a launch-owned TMPDIR', () => {
    expect(ownTmpDir({ TMPDIR: '/var/scratch/ac-x-12' })).toBe('/var/scratch/ac-x-12')
    expect(ownTmpDir({ TMPDIR: '/tmp' })).toBeUndefined()
    expect(ownTmpDir({})).toBeUndefined()
  })

  it('reads this process through the real probe', async () => {
    const stat = await procFootprintProbe.stat(process.pid)

    expect(stat?.cpuTicks).toBeGreaterThan(0)
    expect(stat?.rssKb).toBeGreaterThan(0)
    expect(await procFootprintProbe.stat(0)).toBeUndefined()
    expect(await procFootprintProbe.countFiles('/nonexistent-footprint-dir', 5)).toBeUndefined()
  })
})

describe('pooledTextReader', () => {
  let dir: string

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pooled-read-'))
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await fs.rm(dir, { recursive: true, force: true })
  })

  const fileOf = async (name: string, text: string): Promise<string> => {
    const file = path.join(dir, name)
    await fs.writeFile(file, text)
    return file
  }

  // Kills: stopping after the first buffer, and decoding each buffer on its own.
  it('returns a file longer than one buffer whole, with a character split across two', async () => {
    const text = `${'x'.repeat(PROC_READ_BYTES - 1)}é${'y'.repeat(2 * PROC_READ_BYTES)}`

    expect(await pooledTextReader()(await fileOf('long', text))).toBe(text)
  })

  // Kills: one buffer shared by every read.
  it('keeps the contents of concurrent reads apart', async () => {
    const texts = Array.from({ length: 40 }, (_, i) => `${i},`.repeat(3000))
    const files = await Promise.all(texts.map((text, i) => fileOf(`f${i}`, text)))

    expect(await Promise.all(files.map(pooledTextReader()))).toEqual(texts)
  })

  // Kills: a buffer that is not returned to the pool.
  it('allocates no more buffers over 1,000 reads than were in flight at once', async () => {
    const allocate = vi.fn(() => Buffer.alloc(PROC_READ_BYTES))
    const read = pooledTextReader(allocate)
    const file = await fileOf('small', 'text')

    for (let batch = 0; batch < 100; batch++) await Promise.all(Array.from({ length: 10 }, () => read(file)))

    expect(allocate.mock.calls.length).toBeLessThanOrEqual(10)
  })

  // Kills: closing the handle, or returning the buffer, only when the read succeeds.
  it('closes the handle and keeps the buffer when the read fails', async () => {
    const open = vi.spyOn(fs, 'open')
    const allocate = vi.fn(() => Buffer.alloc(PROC_READ_BYTES))
    const read = pooledTextReader(allocate)

    await expect(read(dir)).rejects.toThrow('EISDIR')
    await expect(read(dir)).rejects.toThrow('EISDIR')

    const handles = await Promise.all(open.mock.results.map(result => result.value as Promise<fs.FileHandle>))
    expect(handles.map(handle => handle.fd)).toEqual([-1, -1])
    expect(allocate).toHaveBeenCalledTimes(1)
  })

  it('reads a pid that has gone as no sample and no children', async () => {
    const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' })
    await new Promise(resolve => child.once('exit', resolve))

    expect(await procFootprintProbe.stat(child.pid as number)).toBeUndefined()
    expect(await procFootprintProbe.children(child.pid as number)).toEqual([])
  })
})

describe('sampling a process tree', () => {
  it('sums the tree for CPU and RSS and counts children', async () => {
    const procs = new Map<number, FakeProc>([
      [10, { ticks: 100, rssKb: 1000, children: [20, 30] }],
      [20, { ticks: 50, rssKb: 500, children: [40] }],
      [30, { ticks: 25, rssKb: 250 }],
      [40, { ticks: 25, rssKb: 250 }],
    ])
    const sampler = new FootprintSampler(fakeProbe(procs))

    await sampler.sample([target])

    expect(sampler.take('a1')).toMatchObject({
      samples: 1,
      cpuSeconds: 2,
      cpuBaselineSeconds: 2,
      rssPeakKb: 2000,
      childrenPeak: 3,
    })
  })

  it('records the CPU already spent at the first sample and the wall time observed since (CC-1711)', async () => {
    const procs = new Map<number, FakeProc>([[10, { ticks: 6000 }]])
    let clock = 1_000_000
    const sampler = new FootprintSampler(fakeProbe(procs), undefined, () => clock)
    await sampler.sample([target])
    clock += 60_000
    procs.set(10, { ticks: 6600 })

    await sampler.sample([target])

    expect(sampler.take('a1')).toMatchObject({ cpuSeconds: 66, cpuBaselineSeconds: 60, wallSeconds: 60 })
  })

  it('counts a process reached from both roots once', async () => {
    const procs = new Map<number, FakeProc>([
      [10, { ticks: 100, rssKb: 100, children: [20] }],
      [20, { ticks: 100, rssKb: 100 }],
    ])
    const sampler = new FootprintSampler(fakeProbe(procs))

    await sampler.sample([{ agentId: 'a1', rootPids: [10, 20] }])

    expect(sampler.peek('a1')).toMatchObject({ cpuSeconds: 2, rssPeakKb: 200 })
  })

  it('keeps the peaks after the tree shrinks', async () => {
    const procs = new Map<number, FakeProc>([
      [10, { ticks: 100, rssKb: 100, children: [20] }],
      [20, { ticks: 300, rssKb: 900 }],
    ])
    const sampler = new FootprintSampler(fakeProbe(procs))
    await sampler.sample([target])
    procs.set(10, { ticks: 120, rssKb: 100 })
    procs.delete(20)

    await sampler.sample([target])

    expect(sampler.take('a1')).toMatchObject({ samples: 2, cpuSeconds: 4, rssPeakKb: 1000, childrenPeak: 1 })
  })

  it('records nothing for an agent whose process could not be read', async () => {
    const sampler = new FootprintSampler(fakeProbe(new Map()))

    await sampler.sample([target])

    expect(sampler.take('a1')).toBeUndefined()
  })

  it('stops reading a root whose pid was recycled', async () => {
    const procs = new Map<number, FakeProc>([[10, { ticks: 100, rssKb: 100, start: 1 }]])
    const sampler = new FootprintSampler(fakeProbe(procs))
    await sampler.sample([target])
    procs.set(10, { ticks: 9000, rssKb: 9000, start: 2 })

    await sampler.sample([target])

    expect(sampler.take('a1')).toMatchObject({ samples: 1, cpuSeconds: 1 })
  })

  it('never reads past the pid budget of a tick', async () => {
    const pids = Array.from({ length: 50 }, (_, i) => 100 + i)
    const procs = new Map<number, FakeProc>([[10, { children: pids }], ...pids.map(p => [p, {}] as const)])
    const probe = fakeProbe(procs)
    const sampler = new FootprintSampler(probe, 5)

    await sampler.sample([target])

    expect(probe.reads).toHaveLength(5)
  })

  it('rotates the first agent so a spent budget does not starve the same one', async () => {
    const procs = new Map<number, FakeProc>([
      [10, { children: [11] }],
      [11, {}],
      [20, { children: [21] }],
      [21, {}],
    ])
    const sampler = new FootprintSampler(fakeProbe(procs), 2)
    const targets = [
      { agentId: 'a', rootPids: [10] },
      { agentId: 'b', rootPids: [20] },
    ]

    await sampler.sample(targets)
    await sampler.sample(targets)

    expect(sampler.peek('a')?.childrenPeak).toBe(1)
    expect(sampler.peek('b')?.childrenPeak).toBe(1)
  })

  it('forgets an agent that left the targets', async () => {
    const procs = new Map<number, FakeProc>([[10, { ticks: 100 }]])
    const sampler = new FootprintSampler(fakeProbe(procs))
    await sampler.sample([target])

    await sampler.sample([])

    expect(sampler.peek('a1')).toBeUndefined()
  })

  it('counts TMPDIR files on the first sample and every Nth after, keeping the peak', async () => {
    const procs = new Map<number, FakeProc>([[10, {}]])
    const files = { dir: '/x/ac-a-1', count: 7 }
    const sampler = new FootprintSampler(fakeProbe(procs, files))
    await sampler.sample([target])
    files.count = 3

    for (let i = 0; i < TMP_SAMPLE_EVERY; i += 1) await sampler.sample([target])

    expect(sampler.peek('a1')?.tmpFilesPeak).toBe(7)
  })

  it('leaves tmp files out when no TMPDIR was read', async () => {
    const procs = new Map<number, FakeProc>([[10, {}]])
    const sampler = new FootprintSampler(fakeProbe(procs))

    await sampler.sample([target])

    expect(sampler.peek('a1')).not.toHaveProperty('tmpFilesPeak')
  })

  it('walks a real child of this process', async () => {
    const child = spawn('sleep', ['30'], { stdio: 'ignore' })
    try {
      const sampler = new FootprintSampler(procFootprintProbe)

      await sampler.sample([{ agentId: 'real', rootPids: [process.pid] }])

      expect(await procFootprintProbe.children(process.pid)).toContain(child.pid)
      expect(sampler.peek('real')?.childrenPeak).toBeGreaterThan(0)
    } finally {
      child.kill('SIGKILL')
    }
  })

  it('stops a real file count at the cap', async () => {
    expect(await procFootprintProbe.countFiles('/proc/self', 3)).toBe(3)
  })
})

describe('choosing targets', () => {
  const agent = (over: Partial<AgentIdentity>): AgentIdentity =>
    ({ agentId: 'a1', name: 'n1', state: 'live', ...over }) as AgentIdentity
  const roster = (agents: AgentIdentity[], over = {}) => ({
    agents: () => agents,
    launcherPid: () => 10,
    hostPid: () => 20,
    isRemote: () => false,
    ...over,
  })

  it('takes both pids of a live local agent', () => {
    expect(footprintTargets(roster([agent({})]))).toEqual([{ agentId: 'a1', rootPids: [10, 20] }])
  })

  it('skips finished, remote and pidless agents', () => {
    expect(footprintTargets(roster([agent({ state: 'exited' })]))).toEqual([])
    expect(footprintTargets(roster([agent({})], { isRemote: () => true }))).toEqual([])
    expect(
      footprintTargets(roster([agent({})], { launcherPid: () => undefined, hostPid: () => undefined })),
    ).toEqual([])
  })
})

describe('the exit row', () => {
  it('round-trips a footprint through meta', () => {
    const footprint = { samples: 3, cpuSeconds: 1.239, rssPeakKb: 10, childrenPeak: 2, tmpFilesPeak: 4 }

    expect(parseFootprintMeta(footprintMeta(footprint) as Record<string, string>)).toEqual({
      ...footprint,
      cpuSeconds: 1.24,
    })
  })

  it('writes nothing for an unmeasured run and reads nothing from a bad one', () => {
    expect(footprintMeta(undefined)).toEqual({})
    expect(parseFootprintMeta({})).toBeUndefined()
    expect(parseFootprintMeta({ footprint: '{' })).toBeUndefined()
    expect(parseFootprintMeta({ footprint: '{"samples":"x"}' })).toBeUndefined()
  })
})
