import { spawn, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { reapBroker } from './broker-harness.js'

/**
 * CC-1787, against a real broker of this test's own under an isolated home: the launcher the broker
 * started becomes a shell on the same pid, its exit code still reaches the event log, and a broker
 * restart leaves the agent running and attached again.
 */

const CLI = path.join(import.meta.dirname, '..', '..', 'dist', 'cli.js')

let dir: string
let workspace: string
let broker: ChildProcess | undefined
let launcherPid: number | undefined

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-wrapb-'))
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-work-'))
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ machineMemoryFreePercent: 1 }))
  stubClaude()
})

afterEach(async () => {
  await reapBroker(dir)
  broker?.kill('SIGKILL')
  broker = undefined
  // The launcher leads its own group, which claude shares.
  if (launcherPid !== undefined && isAlive(launcherPid)) process.kill(-launcherPid, 'SIGKILL')
  launcherPid = undefined
  for (const target of [dir, workspace]) fs.rmSync(target, { recursive: true, force: true })
})

/** Registers, registers again whenever its broker goes, and exits with the code written to `exit-with`. */
const CLAUDE = `
const net = require('node:net')
const fs = require('node:fs')
const { AGENT_CHAT_HOME: home, AGENT_CHAT_NAME: name, AGENT_CHAT_AGENT_ID: agentId } = process.env
fs.writeFileSync(home + '/claude.json', JSON.stringify({ pid: process.pid, ppid: process.ppid }))
const join = () => {
  const sock = net.connect(home + '/chat.sock', () => sock.write(JSON.stringify({
    t: 'register', name, agentId, workingOn: 'wrapper', cwd: process.cwd(), pid: process.pid,
  }) + '\\n'))
  sock.on('data', () => undefined)
  sock.on('error', () => undefined)
  sock.on('close', () => setTimeout(join, 100))
}
join()
setInterval(() => {
  if (fs.existsSync(home + '/exit-with')) process.exit(Number(fs.readFileSync(home + '/exit-with', 'utf8')))
}, 50)
setTimeout(() => process.exit(99), 90000)
`

function stubClaude(): void {
  const bin = path.join(dir, 'bin')
  fs.mkdirSync(bin)
  fs.writeFileSync(path.join(bin, 'stub.js'), CLAUDE)
  fs.writeFileSync(path.join(bin, 'claude'), `#!/bin/sh\nexec '${process.execPath}' '${bin}/stub.js'\n`, {
    mode: 0o755,
  })
}

const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function until<T>(what: string, read: () => T | undefined, timeoutMs = 30_000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = read()
    if (value !== undefined) return value
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  throw new Error(`timed out waiting for ${what}`)
}

const readJson = <T>(file: string): T | undefined => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T
  } catch {
    return undefined
  }
}

const answers = (): Promise<boolean> =>
  new Promise(resolve => {
    const sock = net.connect(path.join(dir, 'chat.sock'), () => resolve(sock.destroy() !== undefined))
    sock.once('error', () => resolve(false))
  })

async function startBroker(): Promise<void> {
  broker = spawn(process.execPath, [CLI, 'broker'], {
    cwd: workspace,
    env: { ...process.env, AGENT_CHAT_HOME: dir, PATH: `${dir}/bin:${process.env.PATH ?? ''}` },
    stdio: 'ignore',
  })
  for (let i = 0; i < 200; i += 1) {
    if (await answers()) return
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  throw new Error('broker never answered on its socket')
}

async function stopBroker(): Promise<void> {
  const old = broker
  const exited = new Promise(resolve => old?.once('exit', resolve))
  old?.kill('SIGTERM')
  await exited
}

async function spawnAgent(name: string): Promise<void> {
  const conn = net.connect(path.join(dir, 'chat.sock'))
  let said = ''
  conn.on('data', chunk => (said += String(chunk)))
  const request = { profile: 'explorer', brief: 'b', cwd: workspace, isolation: 'none', surface: 'headless' }
  conn.write(`${JSON.stringify({ t: 'spawn', name, ...request })}\n`)
  const line = await until('the spawn result', () =>
    said.split('\n').find(l => l.includes('"spawn_result"') && l.endsWith('}')),
  )
  conn.destroy()
  expect(JSON.parse(line)).toMatchObject({ ok: true })
}

interface Row {
  id: number
  kind: string
  meta: Record<string, string>
}

function rowsOf(agentId: string, kind: string): Row[] {
  const db = new DatabaseSync(path.join(dir, 'events.db'), { readOnly: true })
  try {
    const rows = db.prepare('SELECT id, kind, meta FROM events WHERE ref = ? AND kind = ?').all(agentId, kind)
    return rows.map(r => ({
      id: Number(r['id']),
      kind,
      meta: JSON.parse(String(r['meta'] ?? '{}')) as Record<string, string>,
    }))
  } finally {
    db.close()
  }
}

/** The agent's id and the pid the broker recorded when it spawned the node launcher. */
function recorded(): { agentId: string; pid: number } {
  const [agentId = ''] = fs.readdirSync(path.join(dir, 'agents'))
  const state = readJson<{ handle: { pid: number } }>(path.join(dir, 'agents', agentId, 'runtime.json'))
  launcherPid = state?.handle.pid
  return { agentId, pid: launcherPid ?? 0 }
}

const claude = (): { pid: number; ppid: number } | undefined => readJson(path.join(dir, 'claude.json'))

it.runIf(process.platform === 'linux')(
  'records claude’s exit code through the shell on the pid the broker spawned',
  async () => {
    await startBroker()
    await spawnAgent('wrap-exit')
    const { agentId, pid } = recorded()
    expect(fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0')[0]).toBe('/bin/sh')
    expect(claude()?.ppid).toBe(pid)

    fs.writeFileSync(path.join(dir, 'exit-with'), '7')

    const [exit] = await until('the exit row', () => {
      const rows = rowsOf(agentId, 'agent_exited')
      return rows.length === 0 ? undefined : rows
    })
    expect(exit?.meta).toMatchObject({ code: '7' })
    expect(exit?.meta['inferred']).toBeUndefined()
  },
  60_000,
)

it.runIf(process.platform === 'linux')(
  'keeps the agent running and attached across a broker restart',
  async () => {
    await startBroker()
    await spawnAgent('wrap-restart')
    const { agentId, pid } = recorded()
    const before = claude()
    const attached = rowsOf(agentId, 'agent_attached').length

    await stopBroker()
    expect([isAlive(pid), isAlive(before?.pid ?? 0)]).toEqual([true, true])
    await startBroker()

    await until('the agent to attach to the new broker', () =>
      rowsOf(agentId, 'agent_attached').length > attached ? true : undefined,
    )
    expect([isAlive(pid), claude()]).toEqual([true, before])
    expect(rowsOf(agentId, 'agent_exited')).toEqual([])
  },
  60_000,
)
