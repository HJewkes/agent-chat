import fs from 'node:fs'
import path from 'node:path'
import { home } from '../../paths.js'
import { isExecutable, pathCandidates, resolveClaudeBin } from '../claude-bin.js'
import {
  claudeConfigPath,
  hasTrustEntry,
  plannedWorktreeTrustKeys,
  VERIFIED_TRUST_RULE_VERSIONS,
} from '../trust.js'

/**
 * The one place trust is a gate rather than a diagnosis (`trust.ts`): an
 * unattended spawn into an untrusted folder hangs on a dialog nobody answers,
 * so the tick refuses it up front. Anything it cannot determine refuses too.
 */

/** Where a tick-spawned agent's worktree would be cut, which does not exist yet at plan time. */
export const worktreePathFor = (repo: string, agentName: string): string =>
  path.join(repo, '.worktrees', agentName)

/** The version a native install's `versions/<semver>` target names; no other layout has one. */
function versionOf(bin: string): string | undefined {
  try {
    const version = path.basename(fs.realpathSync(bin))
    return /^\d+\.\d+\.\d+$/.test(version) ? version : undefined
  } catch {
    return undefined
  }
}

const SHELL_SHEBANG = /^#!\s*(\S*\/)?(env\s+)?(ba|da|z)?sh\s/
const WRAPPER_READ_LIMIT = 64 * 1024

/** The whole text of a short file; undefined when it is longer than the limit or cannot be read. */
function readShort(file: string): string | undefined {
  try {
    const fd = fs.openSync(file, 'r')
    try {
      const buffer = Buffer.alloc(WRAPPER_READ_LIMIT + 1)
      const length = fs.readSync(fd, buffer, 0, buffer.length, 0)
      return length > WRAPPER_READ_LIMIT ? undefined : buffer.toString('utf8', 0, length)
    } finally {
      fs.closeSync(fd)
    }
  } catch {
    return undefined
  }
}

/**
 * A shell script that can hand on to the next install. A package manager's launcher is one too, but
 * it runs the package under `node_modules`, so it is an install of unknown version.
 */
function isWrapper(bin: string): boolean {
  const text = readShort(bin)
  return text !== undefined && SHELL_SHEBANG.test(text) && !text.includes('node_modules')
}

/** The override is what a spawn runs, so it alone counts; a `PATH` wrapper hands on to an install further down. */
function versionCandidates(env: NodeJS.ProcessEnv): string[] {
  const override = env.AGENT_CHAT_CLAUDE
  if (override && isExecutable(override)) return [override]
  const onPath = pathCandidates(env).filter(isExecutable)
  if (onPath.length > 0) return onPath
  const resolution = resolveClaudeBin({ env, stateDir: home() })
  return 'error' in resolution ? [] : [resolution.bin]
}

/**
 * The version of the `claude` a spawn would run, read without running it. Only a wrapper is looked
 * past: any other candidate with no version is what would run, so its version is unknown.
 */
export function installedClaudeVersion(): string | undefined {
  for (const candidate of versionCandidates(process.env)) {
    const version = versionOf(candidate)
    if (version !== undefined || !isWrapper(candidate)) return version
  }
  return undefined
}

/** Fails closed on a release nobody has read the trust rule of, and names the step that would admit it. */
const unverifiedVersionRefusal = (cliVersion: string): string =>
  `installed Claude Code ${cliVersion} is not one of ${Object.keys(VERIFIED_TRUST_RULE_VERSIONS).join(', ')}, the releases whose trust rule this gate reproduces. ` +
  `Owner step: run \`node scripts/verify-trust-rule.mjs ${cliVersion}\`, compare its output with (a) to (d) in docs/trust-rule-versions.md, ` +
  'and if all four match add the version to VERIFIED_TRUST_RULE_VERSIONS in src/agents/trust.ts with a table row'

export function trustRefusal(
  repo: string,
  cwd: string,
  configDir: string,
  cliVersion: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (env.CLAUDE_CODE_CUSTOM_OAUTH_URL)
    return 'CLAUDE_CODE_CUSTOM_OAUTH_URL is set, so Claude Code reads a differently named trust config file than this gate does'
  if (cliVersion === undefined)
    return 'cannot determine the installed Claude Code version, so its trust rule is unknown'
  if (!Object.hasOwn(VERIFIED_TRUST_RULE_VERSIONS, cliVersion)) return unverifiedVersionRefusal(cliVersion)
  const keys = plannedWorktreeTrustKeys(repo, cwd)
  if (keys === undefined) return `${repo} is not inside a git repository, so no worktree can be cut there`
  const file = claudeConfigPath(configDir)
  const trusted = hasTrustEntry(keys, file)
  if (trusted === true) return undefined
  if (trusted === undefined) return `cannot read ${file}, so trust for ${cwd} is unknown`
  return `no accepted trust entry for ${keys.join(' or ')} in ${file}`
}
