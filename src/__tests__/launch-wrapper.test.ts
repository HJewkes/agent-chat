import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { canWrap, startPath, startScript, wrapperPath, wrapperScript } from '../agents/launch-wrapper.js'
import type { LaunchPlan } from '../agents/types.js'
import { startVerdictBroker } from './helpers/verdict-broker.js'

/**
 * CC-1787, against the built CLI: `run-agent` becomes a shell with the same pid, and what claude
 * sees and how the launcher ends are what the node launcher gives. A plan env name no shell can
 * export keeps a launch on node, which is how these tests reach that path.
 */

const CLI = path.join(import.meta.dirname, '..', '..', 'dist', 'cli.js')
const KEEPS_NODE = { 'CC1787.NODE': '1' }

let stateDir: string
let fakeClaude: string
let agentId: string
let stopBroker: () => void
let launcher: ChildProcess | undefined

beforeEach(async () => {
  agentId = `agt-${randomUUID().slice(0, 8)}`
  stateDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ac-wrap-')))
  fakeClaude = path.join(stateDir, 'fake-claude.js')
  stopBroker = await startVerdictBroker(stateDir)
})

afterEach(() => {
  launcher?.kill('SIGKILL')
  launcher = undefined
  stopBroker()
  fs.rmSync(stateDir, { recursive: true, force: true })
})

const agentDir = (): string => path.join(stateDir, 'agents', agentId)

interface Ended {
  code: number | null
  signal: NodeJS.Signals | null
  stdout: string
}

/** Runs the fake claude under run-agent; `onOutput` sees the launcher once claude first prints. */
function launch(
  script: string,
  plan: Partial<LaunchPlan> = {},
  onOutput: (launcher: ChildProcess) => void = () => undefined,
): Promise<Ended> {
  fs.writeFileSync(fakeClaude, script)
  fs.mkdirSync(agentDir(), { recursive: true })
  const full = { agentId, bin: 'claude', args: [fakeClaude], cwd: stateDir, env: {}, title: 'wrap-seat' }
  fs.writeFileSync(
    path.join(agentDir(), 'plan.json'),
    JSON.stringify({ ...full, surface: 'headless', ...plan }),
  )
  const child = spawn(process.execPath, [CLI, 'run-agent', agentId], {
    env: {
      PATH: '/usr/bin:/bin',
      HOME: stateDir,
      AGENT_CHAT_HOME: stateDir,
      AGENT_CHAT_CLAUDE: process.execPath,
    },
    stdio: ['ignore', 'pipe', 'ignore'],
  })
  launcher = child
  let stdout = ''
  child.stdout.on('data', (chunk: Buffer) => {
    if (stdout === '') onOutput(child)
    stdout += chunk.toString()
  })
  return new Promise(resolve => child.on('close', (code, signal) => resolve({ code, signal, stdout })))
}

const cmdline = (pid: number): string[] => fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0')
const launcherLog = (): string => fs.readFileSync(path.join(agentDir(), 'launcher.log'), 'utf8')

const IDLE = "setInterval(() => {}, 1000); process.stdout.write('ready')\n"

describe.runIf(process.platform === 'linux')('run-agent becoming a shell (CC-1787)', () => {
  it('keeps its pid and its run-agent argv while claude runs, with claude as its direct child', async () => {
    let argv: string[] = []
    const ended = await launch(
      `process.stdout.write(process.env.AGENT_CHAT_LAUNCHER_PID + ' ' + process.ppid); ${IDLE}`,
      {},
      child => {
        argv = cmdline(child.pid ?? 0)
        child.kill('SIGTERM')
      },
    )

    const pid = String(launcher?.pid)
    expect(argv[0]).toBe('/bin/sh')
    expect(argv.slice(2, 4)).toEqual(['run-agent', agentId])
    expect(ended.stdout).toContain(`${pid} ${pid}`)
  })

  it('leaves none of its launch files behind, while claude runs or after', async () => {
    let during: string[] = []
    await launch(IDLE, { stdin: 'the brief', env: { MARK: 'secret' } }, child => {
      during = fs.readdirSync(agentDir()).filter(f => f.startsWith('launch-'))
      child.kill('SIGTERM')
    })

    expect(during).toEqual([`launch-stderr-${launcher?.pid}`])
    expect(fs.readdirSync(agentDir()).filter(f => f.startsWith('launch-'))).toEqual([])
    expect(fs.existsSync(path.join(stateDir, 'hooks', 'gh-write-keys', agentId))).toBe(false)
  })
})

describe('the exit run-agent passes on', () => {
  it.each([
    ['shell', {}],
    ['node', KEEPS_NODE],
  ])('is claude’s own code, 143 included, waiting from %s', async (_waiter, env) => {
    const ended = await launch('process.exit(143)\n', { env })

    expect([ended.code, ended.signal]).toEqual([143, null])
    expect(launcherLog()).toMatch(/exited code=143 signal=none\n$/)
  })

  it.each([
    ['shell', {}],
    ['node', KEEPS_NODE],
  ])('is 128 for a claude a signal killed, waiting from %s', async (_waiter, env) => {
    const ended = await launch("process.kill(process.pid, 'SIGKILL')\n", { env })

    expect([ended.code, ended.signal]).toEqual([128, null])
    expect(launcherLog()).toMatch(/exited code=none signal=SIGKILL\n$/)
  })

  it('is still claude’s code after several signals claude handled', async () => {
    const counts = `let n = 0; process.on('SIGHUP', () => { n += 1; process.stdout.write('got'); if (n === 3) process.exit(5) }); ${IDLE}`

    const ended = await launch(counts, {}, child => {
      for (const at of [0, 300, 600]) setTimeout(() => child.kill('SIGHUP'), at)
    })

    expect(ended.code).toBe(5)
  })
})

/**
 * The race is a few microseconds wide, so the stand-in claude sends the signal itself on its way
 * out, and each case runs the wrapper many times. `launch-exit-main` plays no part in it.
 */
describe.runIf(process.platform === 'linux')('a signal landing as claude ends', () => {
  const RUNS = 300
  const AT_ONCE = 10

  /** How one wrapper run ended: its exit code, and what launcher.log says without times and pids. */
  function endOf(run: number, claude: string): Promise<string> {
    const dir = path.join(stateDir, `run-${run}`)
    fs.mkdirSync(dir)
    fs.writeFileSync(startPath(dir), `exec /bin/sh -c '${claude}'\n`)
    const spec = { agentId, agentDir: dir, title: 'seat', label: 'l', node: '/bin/true', exitArgs: [] }
    fs.writeFileSync(wrapperPath(dir), wrapperScript(spec))
    const child = spawn('/bin/sh', [wrapperPath(dir)], { detached: true, stdio: 'ignore' })
    return new Promise(resolve =>
      child.on('close', code => {
        const log = fs.readFileSync(path.join(dir, 'launcher.log'), 'utf8')
        const events = log.match(/received SIG\w+|exited code=.*/g) ?? []
        resolve([`exit ${code}`, ...events].join(', '))
      }),
    )
  }

  async function distinctEnds(claude: string): Promise<string[]> {
    const ends = new Set<string>()
    for (let run = 0; run < RUNS; run += AT_ONCE) {
      const batch = Array.from({ length: AT_ONCE }, (_, i) => endOf(run + i, claude))
      for (const end of await Promise.all(batch)) ends.add(end)
    }
    return [...ends]
  }

  it.each([
    [
      'the signal that killed the whole group',
      'kill -TERM 0; sleep 9',
      'exit 128, received SIGTERM, exited code=none signal=SIGTERM',
    ],
    [
      'claude’s own zero exit',
      'kill -HUP $PPID; exit 0',
      'exit 0, received SIGHUP, exited code=0 signal=none',
    ],
    [
      'claude’s own failing exit',
      'kill -HUP $PPID; exit 7',
      'exit 7, received SIGHUP, exited code=7 signal=none',
    ],
  ])(
    'is reported as %s, every time',
    async (_what, claude, expected) => {
      expect(await distinctEnds(`trap "" HUP; ${claude}`)).toEqual([expected])
    },
    60_000,
  )
})

/** Everything claude inherits that a shell could change. The launcher's own pid is the one honest difference. */
const REPORT = `
const fs = require('node:fs')
const { status } = require('node:child_process').spawnSync('true')
const { AGENT_CHAT_LAUNCHER_PID, 'CC1787.NODE': _, ...env } = process.env
const text = JSON.stringify(env).replaceAll('-' + process.ppid, '-PID')
process.stdout.write(JSON.stringify({ env: JSON.parse(text), cwd: process.cwd(), argv: process.argv.slice(2), brief: fs.readFileSync(0, 'utf8'), status }))
`

describe('what claude inherits', () => {
  const plan = {
    args: [] as string[],
    env: { QUOTED: `it's "odd" $HOME \`x\`\nline two \\`, EMPTY: '' },
    stdin: `brief with 'quotes'\n$PATH`,
  }

  it('is the same from the shell as from node: env, cwd, arguments and brief', async () => {
    const args = [fakeClaude, '', "a 'b'", '$(id)', 'two\nlines', '--flag=x']

    const viaShell = await launch(REPORT, { ...plan, args })
    const viaNode = await launch(REPORT, { ...plan, args, env: { ...plan.env, ...KEEPS_NODE } })

    const seen = JSON.parse(viaShell.stdout) as { argv: string[]; env: Record<string, string> }
    expect(seen).toEqual(JSON.parse(viaNode.stdout))
    expect(seen.argv).toEqual(args.slice(1))
    expect(seen.env['QUOTED']).toBe(plan.env.QUOTED)
  })

  // A fake claude in node resets its own signals, so this one is a shell script.
  it.runIf(process.platform === 'linux')('ignores no signal, though node and shells do', async () => {
    const bin = path.join(stateDir, 'claude-sh')
    fs.writeFileSync(bin, '#!/bin/sh\nexec /bin/grep SigIgn /proc/self/status\n', { mode: 0o755 })

    const ended = await launch('', { bin })

    expect(ended.stdout.trim()).toMatch(/^SigIgn:\s+0+$/)
  })
})

describe('the scripts', () => {
  const spec = {
    agentId: 'a1',
    agentDir: "/state/it's",
    title: '$(touch /tmp/x)',
    label: 'l',
    node: '/n',
    exitArgs: [],
  }

  it('quotes every value it is given', () => {
    const script = wrapperScript(spec)

    expect(script).toContain("'$(touch /tmp/x)'")
    expect(script).toContain(`'/state/it'\\''s/launcher.log'`)
  })

  it('unsets what the launcher had and claude must not, before starting claude', () => {
    const plan = { agentId: 'a1', bin: 'claude', args: [], cwd: '/w', env: {}, title: 't' }

    const script = startScript('/s', '/c', { ...plan, surface: 'tmux-window' }, { KEPT: '1' }, [
      'GONE',
      'KEPT',
    ])

    expect(script).toMatch(/unset GONE\n[^]*export KEPT='1'\nexec /)
    expect(script).not.toContain('unset KEPT')
    expect(script).not.toContain('launch-stderr')
  })

  it('wraps nothing off Linux', () => {
    expect(canWrap(stateDir, 'darwin')).toBe(false)
  })
})
