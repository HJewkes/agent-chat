import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import {
  clearOutputTail,
  launchEnv,
  paneEscapes,
  shellQuote,
  type LaunchPlan,
  type RunAgentOptions,
} from '@titan-design/agent-surface'
import { distDir } from '../paths.js'
import { stderrLogPath } from './launch-exit.js'
import { launcherLogPath } from './launcher-signals.js'

/**
 * CC-1787: `run-agent` does its setup in node, then execve's into a small `/bin/sh` that starts
 * claude, forwards signals, waits, and exits as node did. The pid does not change, so the broker's
 * child handle, `AGENT_CHAT_LAUNCHER_PID` and every `run-agent <id>` argv match keep working, and
 * an idle agent costs a shell instead of a node process.
 *
 * Linux with dash only. Anything else, or a launch the shell cannot carry exactly, gets
 * `undefined` here and stays on the node launcher.
 */

const SH = '/bin/sh'
/**
 * Node ignores SIGPIPE and SIGXFSZ, and a shell ignores SIGINT and SIGQUIT in a background job.
 * An ignored signal is inherited across exec, so without this claude and its tools would get all four.
 * The second env drops the RUST_SIGPIPE that the uutils env puts in for the first.
 */
const CLEAN_EXEC = '/usr/bin/env --default-signal=INT,QUIT,PIPE,XFSZ -- /usr/bin/env -u RUST_SIGPIPE'

/**
 * Sets `code` and `signal` from a finished background job. `$?` is 143 both for a claude that
 * exited 143 and for one SIGTERM killed, and the broker tells those apart; `jobs` does too. It goes
 * through a file because dash's `$(jobs)` runs in a subshell that has no jobs.
 */
const READ_STATUS = `
read_status() {
  code=$1; signal=none; ended=
  [ "$1" -gt 128 ] || return 0
  jobs >"$2" 2>/dev/null
  read -r ended <"$2" 2>/dev/null
  /bin/rm -f "$2"
  case $ended in ''|*Done*) return 0 ;; esac
  signal=SIG$(kill -l "$(($1 - 128))"); code=none
}`

const PROBE = `${READ_STATUS}
[ -z "$BASH_VERSION" ] || exit 1
${CLEAN_EXEC} -C / -- ${SH} -c 'kill -TERM $$' & wait $! 2>/dev/null; read_status $? "$1"; killed="$code $signal"
${CLEAN_EXEC} -C / -- ${SH} -c 'exit 143' & wait $! 2>/dev/null; read_status $? "$1"
echo "$killed $code $signal"`

/** Whether this machine's sh, env and node can carry a launch; asked by doing it. */
export function canWrap(agentDir: string, platform: NodeJS.Platform = process.platform): boolean {
  if (platform !== 'linux' || typeof process.execve !== 'function') return false
  const probe = spawnSync(SH, ['-c', PROBE, SH, jobsPath(agentDir)], {
    encoding: 'utf8',
    timeout: 5000,
  })
  return probe.stdout?.trim() === 'none SIGTERM 143 none'
}

export interface WrapperSpec {
  agentId: string
  agentDir: string
  /** The name in `launcher.log`. */
  title: string
  label: string
  node: string
  /** Arguments of `launch-exit-main.js` after the launcher pid. */
  exitArgs: readonly string[]
}

/** Named by launcher pid: a mode switch starts an agent's next launch while its last is still ending. */
const launchFile =
  (stem: string) =>
  (agentDir: string, pid: number = process.pid): string =>
    path.join(agentDir, `${stem}-${pid}`)
export const wrapperPath = launchFile('launch-wrapper')
export const startPath = launchFile('launch-start')
const briefPath = launchFile('launch-brief')
const jobsPath = launchFile('launch-jobs')

/**
 * The script that waits on claude. It is one function called on the last line, so the shell has
 * read all of it before it waits, and the file can go.
 *
 * `wait` returns early when a trapped signal lands, hence the loop. Once `wait` has returned
 * claude's own status, dash gives claude's job slot to the next command it forks, and the status
 * and `jobs` line are lost. So the trap runs builtins only, and signals are logged either while
 * claude is unreaped (`kill -0` finds it) or after `read_status`.
 */
export function wrapperScript(spec: WrapperSpec): string {
  const q = shellQuote
  const exitMain = path.join(distDir(), 'agents', 'launch-exit-main.js')
  return `#!/bin/sh
${READ_STATUS}
log() {
  printf '%s %s %s\\n' "$(/bin/date -u +%Y-%m-%dT%H:%M:%S.%3NZ)" ${q(spec.title)} "$1" 2>/dev/null >>${q(launcherLogPath(spec.agentDir))}
}
forward() {
  received="$received$1 "
  [ -z "$pid" ] || kill -s "$1" "$pid" 2>/dev/null
}
log_received() {
  while [ -n "$received" ]; do
    log "received SIG\${received%% *} sender_pid=unavailable $(/bin/ps -o ppid=,pgid= -p $$ | { read -r ppid pgid; echo "ppid=\${ppid:-unknown} pgid=\${pgid:-unknown}"; })"
    received=\${received#* }
  done
}
main() {
  pid=; received=
  trap 'forward TERM' TERM; trap 'forward INT' INT; trap 'forward HUP' HUP
  exec 3<&0
  { . ${q(startPath(spec.agentDir))}; } <&3 3<&- &
  pid=$!
  for early in $received; do kill -s "$early" "$pid" 2>/dev/null; done
  while :; do
    wait "$pid" 2>/dev/null; status=$?
    [ -n "$received" ] || break
    kill -0 "$pid" 2>/dev/null || { wait "$pid" 2>/dev/null; status=$?; break; }
    log_received
  done
  claude=$pid; pid=
  read_status "$status" ${q(jobsPath(spec.agentDir))}
  log_received
  log "child pid=$claude exited code=$code signal=$signal"
  echo ${q(`${spec.label}: agent=${spec.agentId} exited`)} "code=$code signal=$signal" >&2
  ${[spec.node, exitMain].map(q).join(' ')} $$ ${spec.exitArgs.map(q).join(' ')}
  log_received
  [ "$signal" = none ] || exit 128
  exit "$code"
}
main
`
}

/** Shells set these for themselves, so claude would see them where node passed none. */
const SHELL_SET = ['PWD', 'OLDPWD']

/** What becomes claude: its exact env, cwd, arguments and stdin, on the wrapper's own child pid. */
export function startScript(
  agentDir: string,
  bin: string,
  plan: LaunchPlan,
  env: Record<string, string>,
  inherited: readonly string[],
): string {
  const q = shellQuote
  const dropped = [...new Set([...inherited, ...SHELL_SET])].filter(n => isShellName(n) && !(n in env))
  const headless = plan.stdin !== undefined
  return [
    ...(headless ? [`exec <${q(briefPath(agentDir))} 2>>${q(stderrLogPath(agentDir))}`] : []),
    `/bin/rm -f ${[briefPath, startPath, wrapperPath].map(file => q(file(agentDir))).join(' ')}`,
    ...dropped.map(name => `unset ${name}`),
    ...Object.entries(env).map(([name, value]) => `export ${name}=${q(value)}`),
    `exec ${CLEAN_EXEC} -C ${q(plan.cwd)} -- ${[bin, ...plan.args].map(q).join(' ')}`,
    '',
  ].join('\n')
}

const isShellName = (name: string): boolean => /^[A-Za-z_][A-Za-z0-9_]*$/.test(name)

/** `env` reads a word with `=` as an assignment, and an error starting claude is node's to report. */
function canStart(bin: string, cwd: string, env: Record<string, string>): boolean {
  if (!path.isAbsolute(bin) || bin.includes('=') || !Object.keys(env).every(isShellName)) return false
  try {
    fs.accessSync(bin, fs.constants.X_OK)
    return fs.statSync(bin).isFile() && fs.statSync(cwd).isDirectory()
  } catch {
    return false
  }
}

function writePrivate(file: string, text: string): void {
  fs.rmSync(file, { force: true })
  fs.writeFileSync(file, text, { mode: 0o600 })
}

export interface WrappedLaunch {
  file: string
  argv: string[]
}

/**
 * Writes the scripts for this launch and returns what to execve, or undefined to launch from node.
 * `bin` is already resolved.
 */
export function prepareWrapper(
  plan: LaunchPlan,
  bin: string,
  options: RunAgentOptions & { baseEnv: Record<string, string> },
  exitArgs: readonly string[],
): WrappedLaunch | undefined {
  const { agentDir, baseEnv, label = 'run-agent' } = options
  const env = launchEnv(plan.env, baseEnv, process.pid, plan.unsetEnv, options.launcherPidEnv)
  if (!canStart(bin, plan.cwd, env) || !canWrap(agentDir)) return undefined
  const { agentId, stdin } = plan
  const title = plan.title || agentId
  clearOutputTail(agentDir)
  if (stdin !== undefined) {
    writePrivate(briefPath(agentDir), stdin)
    writePrivate(stderrLogPath(agentDir), '')
  }
  writePrivate(startPath(agentDir), startScript(agentDir, bin, plan, env, Object.keys(process.env)))
  writePrivate(
    wrapperPath(agentDir),
    wrapperScript({ agentId, agentDir, title, label, node: process.execPath, exitArgs }),
  )
  return { file: SH, argv: [SH, wrapperPath(agentDir), 'run-agent', agentId] }
}

/** Replaces this process; nothing after it runs. The wrapper keeps node's env, never claude's. */
export function becomeWrapper(launch: WrappedLaunch, plan: LaunchPlan, options: RunAgentOptions): void {
  process.stdout.write(paneEscapes(plan, process.env, options.paneSources))
  process.execve?.(launch.file, launch.argv, process.env)
}
