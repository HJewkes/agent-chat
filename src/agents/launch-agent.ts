import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  LaunchBinUnresolved,
  runAgent,
  type LaunchPlan,
  type RunAgentOptions,
} from '@titan-design/agent-surface'
import { withShimOnPath, writeGhShim } from '../gh-shim/install.js'
import { gitMirrorDirFor } from '../leak-guard/git-mirror.js'
import { GIT_SHIM_DIR_ENV } from '../leak-guard/git-shim.js'
import { removeGhWriteKey, writeGhWriteKey } from '../gh-shim/write-key.js'
import { agentDir, distDir, ghShimDir, ghWriteKeysDir, home } from '../paths.js'
import { pinnedGitEnv } from '../git.js'
import { agentEnv, type AgentEnvOptions } from './agent-env.js'
import { resolveBasePath } from './base-path.js'
import { recordClaudeBin, resolveClaudeBin } from './claude-bin.js'
import { DEFAULT_ACCOUNT_ENV } from './config-dir.js'
import { resolveOrphanReapKill } from '../config.js'
import { logEvent } from '../broker/log.js'
import { LAUNCHER_PID_ENV } from './launcher.js'
import { reapOwnLaunch, realExitDeps } from './orphan-reap.js'
import {
  diskHarnessRoot,
  diskTmpRoot,
  realExitTmpDeps,
  removeOwnTmpDir,
  TMP_ROOT,
  type AgentTmpRequest,
} from './agent-tmpdir.js'
import { watchLauncherSignals } from './launcher-signals.js'
import { diskPaneSources } from './pane-sources.js'
import { readLaunchPlan } from './launch-files.js'
import { holderOf } from './launch-guard.js'
import { continueStarted } from './launch-plan.js'
import { findTranscript } from './transcript.js'
import { INTEGRITY_MODE } from '../broker/integrity-wired.js'
import { askBroker, RELAUNCH_REFUSED_EXIT, relaunchRefusal, type AskRelaunch } from './relaunch-integrity.js'
import { reviewerScratchDir, withScratchAddDir } from './reviewer-tree.js'

/**
 * Resolve `plan.bin` to an absolute path without depending on `PATH` (CC-132). Only
 * `'claude'` is resolved: the plan keeps `bin: 'claude'` so a stored plan stays readable.
 */
function resolveBin(bin: string): string {
  if (bin !== 'claude') return bin
  const resolution = resolveClaudeBin({ env: process.env, stateDir: home() })
  if ('error' in resolution) throw new LaunchBinUnresolved(resolution.error)
  if (resolution.source === 'path') recordClaudeBin(home(), resolution.bin)
  return resolution.bin
}

/** Puts the REST-backed `gh` first on PATH; a failure to write it costs the agent the shim, not the spawn. */
function withGhShim(env: Record<string, string>): Record<string, string> {
  try {
    return withShimOnPath(
      env,
      writeGhShim(
        ghShimDir(),
        process.execPath,
        path.join(distDir(), 'gh-shim', 'main.js'),
        ghWriteKeysDir(),
      ),
    )
  } catch (err) {
    process.stderr.write(`agent-chat run-agent: gh shim not installed: ${(err as Error).message}\n`)
    return env
  }
}

/** Last applied, so first on PATH: the push guard sits ahead of every other shim dir. */
function withGitShim(env: Record<string, string>): Record<string, string> {
  const dir = env[GIT_SHIM_DIR_ENV]
  return dir === undefined ? env : withShimOnPath(env, dir)
}

/** TP-4249: the shim's mirror as git's exec-path, so a shell git starts finds the shim; absent when none was built. */
function gitExecPathFor(env: Record<string, string>): Record<string, string> {
  const dir = env[GIT_SHIM_DIR_ENV]
  if (dir === undefined || !fs.existsSync(gitMirrorDirFor(dir))) return {}
  return { GIT_EXEC_PATH: gitMirrorDirFor(dir) }
}

/** `agentEnv()` with a PATH that keeps agent-chat, gh and sbin however the broker was started (CC-456). */
export function agentBaseEnv(
  parent: NodeJS.ProcessEnv = process.env,
  resolvePath: (env: NodeJS.ProcessEnv) => string = env => resolveBasePath({ env, stateDir: home() }),
  options: AgentEnvOptions = {},
): Record<string, string> {
  return { ...agentEnv(parent, options), PATH: resolvePath(parent) }
}

const GIT_CONFIG_PAIR = /^GIT_CONFIG_(COUNT|KEY_\d+|VALUE_\d+)$/

/**
 * The git pin for the env the launcher will build from base and plan, as entries to put in the plan:
 * a narrowed caller list and every config pair, so the plan's layer never leaves the
 * `protocol.ext.allow=never` pair past a smaller count (CC-1607).
 */
function gitPinFor(planEnv: Record<string, string>, base: Record<string, string>): Record<string, string> {
  const pinned = pinnedGitEnv({ ...base, ...planEnv })
  const pin: Record<string, string> = {}
  for (const [name, value] of Object.entries(pinned)) {
    if (name === 'GIT_ALLOW_PROTOCOL' || GIT_CONFIG_PAIR.test(name)) pin[name] = value
  }
  return pin
}

/**
 * The plan with the shim dirs on its PATH. The launcher layers `plan.env` over the base env,
 * so a PATH the plan sets wins over the base's: the shims go onto whichever PATH will win.
 * The git protocol pin is applied the same way, so a profile's env cannot re-enable `ext` (CC-1095),
 * and so is GIT_EXEC_PATH, so a profile cannot move git's helpers off the shim's mirror (TP-4249).
 */
export function withShims(plan: LaunchPlan, base: Record<string, string> = agentBaseEnv()): LaunchPlan {
  const env = {
    ...(plan.env.PATH === undefined && base.PATH !== undefined ? { PATH: base.PATH } : {}),
    ...plan.env,
  }
  const { PATH } = withGitShim(withGhShim(env))
  const { GIT_ALLOW_PROTOCOL: _stale, ...planEnv } = plan.env
  return {
    ...plan,
    env: {
      ...planEnv,
      ...(PATH === undefined ? {} : { PATH }),
      ...gitPinFor(plan.env, base),
      ...gitExecPathFor(plan.env),
    },
  }
}

/** Where the launch's private TMPDIR goes, beyond its name and pid. Injected by tests. */
export type LaunchTmp = Omit<AgentTmpRequest, 'name' | 'pid'>

/**
 * CC-1264: every Linux launch's TMPDIR goes on disk. /tmp is a 1M-inode tmpfs shared with every
 * agent's harness output, so one runaway install there starves them all, and an install on the
 * home disk can hardlink from the pnpm store on the same filesystem. macOS keeps /tmp.
 */
export function launchTmpRoot(
  platform: NodeJS.Platform = process.platform,
  homeDir: string = os.homedir(),
): string {
  return platform === 'linux' ? diskTmpRoot(homeDir) : TMP_ROOT
}

/** `agentEnv()`, never `process.env`: the launched agent must not inherit the broker's credentials. */
export function launchOptions(agentId: string, name?: string, tmp: LaunchTmp = {}): RunAgentOptions {
  const options = name === undefined ? {} : { agentTmp: { ...tmp, name, pid: process.pid } }
  return {
    agentDir: agentDir(agentId),
    baseEnv: agentBaseEnv(process.env, undefined, options),
    resolveBin,
    launcherPidEnv: LAUNCHER_PID_ENV,
    paneSources: diskPaneSources,
    label: 'agent-chat run-agent',
  }
}

/** The account dir the launched claude will use: the plan's, else the home one if the plan unsets it. */
export function planConfigDir(plan: LaunchPlan, base: NodeJS.ProcessEnv = process.env): string | undefined {
  if (plan.env.CLAUDE_CONFIG_DIR !== undefined) return plan.env.CLAUDE_CONFIG_DIR
  if (plan.unsetEnv?.includes('CLAUDE_CONFIG_DIR')) return path.join(os.homedir(), '.claude')
  return base.CLAUDE_CONFIG_DIR
}

/**
 * CC-1770: the plan with the default account pinned when claude will start with no `CLAUDE_CONFIG_DIR`.
 * Done at launch, which every surface goes through, so a plan stored before the pin existed gets it too.
 */
export function withAccountPin(plan: LaunchPlan, base: NodeJS.ProcessEnv = process.env): LaunchPlan {
  const unset = plan.unsetEnv?.includes('CLAUDE_CONFIG_DIR') === true
  const dir = unset ? undefined : (plan.env.CLAUDE_CONFIG_DIR ?? base.CLAUDE_CONFIG_DIR)
  // An empty value counts as unset, as a wrapper reads it.
  return dir ? plan : { ...plan, env: { ...plan.env, ...DEFAULT_ACCOUNT_ENV } }
}

/**
 * `agent-chat run-agent <id>`: the verb every stored relaunch script calls. `ask` is the ledger
 * gate (TP-4256 A3), absent while `INTEGRITY_MODE` is `off`; it runs before the plan is even read.
 * In `shadow` it asks, so the broker writes what it would deny, and launches whatever the answer.
 */
export async function runAgentVerb(
  agentId: string,
  ask: AskRelaunch | undefined = INTEGRITY_MODE === 'off' ? undefined : askBroker,
): Promise<void> {
  const refused = ask === undefined ? undefined : await relaunchRefusal(agentId, ask)
  if (refused !== undefined && INTEGRITY_MODE !== 'shadow') {
    process.stderr.write(`${refused}\n`)
    process.exit(RELAUNCH_REFUSED_EXIT)
  }
  const stored = readLaunchPlan(agentId)
  const dir = planConfigDir(stored)
  const continued = continueStarted(stored, id => findTranscript(stored.cwd, id, dir).exists)
  if (continued !== stored) refuseIfHeld(agentId, continued, dir)
  const shimmed = withShims(withAccountPin(continued))
  const name = shimmed.env.AGENT_CHAT_NAME
  const root = launchTmpRoot()
  const options = launchOptions(agentId, name, { root })
  const plan = withScratchAddDir(shimmed, reviewerScratchDir({ ...options.baseEnv, ...shimmed.env }))
  watchLauncherSignals(agentDir(agentId), plan.title || agentId)
  mintGhWriteKey(agentId)
  process.on('exit', launchExitHook(agentId, name, root))
  runAgent(plan, options)
}

/**
 * CC-1644: minted here, after the held-launch check and from fresh dist, never in the broker's
 * writeLaunchFiles, so a new key format needs no broker restart. A failure costs gh-write its ticket.
 */
function mintGhWriteKey(agentId: string): void {
  try {
    writeGhWriteKey(agentId)
  } catch (err) {
    process.stderr.write(`agent-chat run-agent: gh-write key not written: ${(err as Error).message}\n`)
  }
}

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
): () => void {
  return () => {
    steps.reap(agentId, process.pid, realExitDeps(logEvent, resolveOrphanReapKill()))
    steps.removeKey(agentId)
    if (name === undefined) return
    const deps = realExitTmpDeps(logEvent)
    steps.removeTmp(name, agentId, process.pid, deps, root)
    steps.removeTmp(name, agentId, process.pid, deps, diskHarnessRoot(homeDir))
  }
}

function refuseIfHeld(agentId: string, plan: LaunchPlan, dir: string | undefined): void {
  const sessionId = plan.args[plan.args.indexOf('--resume') + 1] ?? ''
  const holder = holderOf(agentId, sessionId, [process.pid, process.ppid], undefined, dir)
  if (holder !== undefined) {
    process.stderr.write(`agent-chat run-agent: already running as pid ${holder}; not launched twice\n`)
    process.exit(75)
  }
  process.stderr.write(`agent-chat run-agent: transcript for session ${sessionId} exists; resuming it\n`)
}
