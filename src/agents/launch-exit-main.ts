import { agentDir } from '../paths.js'
import { keepStderrTail, launchExitHook } from './launch-exit.js'
import { FORWARDED_SIGNALS } from './launcher-signals.js'

/**
 * The short-lived node a launch wrapper runs once claude has exited (CC-1787):
 * `launch-exit-main.js <launcher pid> <agent id> <tmp root> [agent name]`.
 */
// Claude is gone, so a signal has nobody to reach; dying of one would only skip the cleanup.
for (const signal of FORWARDED_SIGNALS) process.on(signal, () => undefined)

const [pid = '', agentId = '', root = '', name] = process.argv.slice(2)
const launcherPid = Number(pid)
try {
  process.stderr.write(await keepStderrTail(agentDir(agentId), launcherPid))
} catch (err) {
  process.stderr.write(`agent-chat run-agent: stderr tail not kept: ${(err as Error).message}\n`)
}
launchExitHook(agentId, name, root, undefined, undefined, launcherPid)()
