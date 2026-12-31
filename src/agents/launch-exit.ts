import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { OUTPUT_TAIL_BYTES, writeOutputTail } from '@titan-design/agent-surface'
import { logEvent } from '../broker/log.js'
import { resolveOrphanReapKill } from '../config.js'
import { removeGhWriteKey } from '../gh-shim/write-key.js'
import { diskHarnessRoot, realExitTmpDeps, realTmpProcessTable, removeOwnTmpDir } from './agent-tmpdir.js'
import { realExitDeps, reapOwnLaunch } from './orphan-reap.js'

/** What a launch does once claude has exited, whichever process is waiting on it (CC-1787). */

export interface LaunchExitSteps {
  reap: typeof reapOwnLaunch
  removeTmp: typeof removeOwnTmpDir
  removeKey: typeof removeGhWriteKey
}

const realExitSteps: LaunchExitSteps = {
  reap: reapOwnLaunch,
  removeTmp: removeOwnTmpDir,
  removeKey: removeGhWriteKey,
}

/**
 * Reaps the launch's orphans and removes its gh-write key, then removes its TMPDIR from the same
 * root it was made under, and its Claude Code harness dir (CC-1266).
 */
export function launchExitHook(
  agentId: string,
  name: string | undefined,
  root: string,
  steps: LaunchExitSteps = realExitSteps,
  homeDir: string = os.homedir(),
  launcherPid: number = process.pid,
): () => void {
  return () => {
    steps.reap(agentId, launcherPid, realExitDeps(logEvent, resolveOrphanReapKill()))
    steps.removeKey(agentId)
    if (name === undefined) return
    const deps = realExitTmpDeps(logEvent)
    steps.removeTmp(name, agentId, launcherPid, deps, root)
    steps.removeTmp(name, agentId, launcherPid, deps, diskHarnessRoot(homeDir))
  }
}

/** Where a shell-waited headless claude's stderr goes while it runs. */
export const stderrLogPath = (agentDir: string, launcherPid: number = process.pid): string =>
  path.join(agentDir, `launch-stderr-${launcherPid}`)

/** How long a process claude left behind may still add to its stderr, as agent-surface's launcher allows. */
const STDERR_FLUSH_MS = 250
/** UTF-8 takes at most four bytes a character. */
const TAIL_READ_BYTES = OUTPUT_TAIL_BYTES * 4

function readTail(file: string): string {
  const fd = fs.openSync(file, 'r')
  try {
    const { size } = fs.fstatSync(fd)
    const buffer = Buffer.alloc(Math.min(size, TAIL_READ_BYTES))
    const read = fs.readSync(fd, buffer, 0, buffer.length, size - buffer.length)
    return buffer.toString('utf8', 0, read).slice(-OUTPUT_TAIL_BYTES)
  } finally {
    fs.closeSync(fd)
  }
}

function isHeldOpen(file: string): boolean {
  const table = realTmpProcessTable()
  return table.pids().some(pid => table.fds(pid).includes(file))
}

/** Leaves the bounded tail of the stderr log where the broker reads it, and returns it. */
export async function keepStderrTail(agentDir: string, launcherPid: number): Promise<string> {
  const file = stderrLogPath(agentDir, launcherPid)
  if (!fs.existsSync(file)) return ''
  if (isHeldOpen(fs.realpathSync(file))) await new Promise(resolve => setTimeout(resolve, STDERR_FLUSH_MS))
  const tail = readTail(file)
  writeOutputTail(agentDir, tail)
  fs.rmSync(file, { force: true })
  return tail
}
