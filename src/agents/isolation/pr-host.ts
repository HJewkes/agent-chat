import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { childEnv } from '../../exec.js'

/**
 * CC-1758: `gh` fails in a repo whose origin is not on GitHub, and that failure used to read as "could
 * not tell" forever. This says when the failure is final: `gh` names no known host among the remotes,
 * and every remote URL is readable and leads somewhere other than GitHub. Anything less is "could not tell".
 */

const execFileAsync = promisify(execFile)
const READ_TIMEOUT_MS = 15_000

/** Runs one command to its stdout; rejects on any failure, with `stderr` on the error as `execFile` does. */
export type Exec = (bin: string, args: readonly string[], cwd: string) => Promise<string>

export const execRead: Exec = async (bin, args, cwd) => {
  const opts = { cwd, env: childEnv(), encoding: 'utf8' as const, timeout: READ_TIMEOUT_MS }
  return (await execFileAsync(bin, [...args], opts)).stdout
}

/** The repo cannot have a pull request `gh` would list; every other failure stays a plain error. */
export class NoPrHostError extends Error {
  constructor() {
    super('no remote is on GitHub')
  }
}

const NO_KNOWN_HOST = /none of the git remotes configured for this repository point to a known GitHub host/i

/** Runs a `gh` read in `gitRoot`, turning its "no GitHub remote" failure into NoPrHostError once the remotes agree. */
export async function ghRead(exec: Exec, args: readonly string[], gitRoot: string): Promise<string> {
  try {
    return await exec('gh', args, gitRoot)
  } catch (err) {
    const stderr = String((err as { stderr?: unknown }).stderr ?? '')
    if (NO_KNOWN_HOST.test(stderr) && (await isOffGitHub(exec, gitRoot))) throw new NoPrHostError()
    throw err
  }
}

/** True only when every remote was read and none leads to GitHub, directly or through a local mirror. */
export async function isOffGitHub(exec: Exec, gitRoot: string): Promise<boolean> {
  try {
    const urls = await remoteUrls(exec, gitRoot)
    if (urls.length === 0) return false
    for (const url of urls) if (!(await leadsElsewhere(exec, url))) return false
    return true
  } catch {
    return false
  }
}

/** As configured and as rewritten: an `insteadOf` can hide a GitHub URL behind a mirror path, or the reverse. */
async function remoteUrls(exec: Exec, dir: string): Promise<string[]> {
  const configured = await exec('git', ['config', '--get-regexp', '^remote\\..*\\.(push)?url$'], dir)
  const effective = await exec('git', ['remote', '-v'], dir)
  const lines = (out: string): string[] => out.split('\n').filter(line => line !== '')
  return [
    ...new Set([
      ...lines(configured).map(line => line.replace(/^\S+ /, '')),
      ...lines(effective).map(line => line.replace(/^[^\t]*\t/, '').replace(/ \((fetch|push)\).*$/, '')),
    ]),
  ]
}

const SCP_FORM = /^(?:[^@/\s]+@)?([^:/\s]+):(?!\/\/)/
const WEB_SCHEMES = new Set(['http:', 'https:', 'git:'])

async function leadsElsewhere(exec: Exec, url: string): Promise<boolean> {
  if (url.startsWith('/')) return isPlainLocalRepo(exec, url)
  const scp = SCP_FORM.exec(url)?.[1]
  if (scp !== undefined) return isOtherHost(await sshHost(exec, scp))
  const { protocol, hostname, pathname } = new URL(url)
  if (protocol === 'file:' && hostname === '') return isPlainLocalRepo(exec, decodeURIComponent(pathname))
  if (protocol === 'ssh:') return isOtherHost(await sshHost(exec, hostname))
  return WEB_SCHEMES.has(protocol) && isOtherHost(hostname)
}

/** A bare repo with remotes of its own may mirror GitHub, so only one without any counts. */
async function isPlainLocalRepo(exec: Exec, dir: string): Promise<boolean> {
  await exec('git', ['rev-parse', '--git-dir'], dir)
  return (await exec('git', ['remote'], dir)).trim() === ''
}

/** `ssh -G` prints the config a connection would use, so a `Host` alias resolves without connecting. */
async function sshHost(exec: Exec, host: string): Promise<string> {
  if (!/^[a-z0-9][\w.-]*$/i.test(host)) return ''
  const config = await exec('ssh', ['-G', host], '/')
  return /^hostname (\S+)$/im.exec(config)?.[1] ?? ''
}

/** A dotless name is an alias or a tunnel and an address names nobody, so neither proves the host is not GitHub. */
function isOtherHost(host: string): boolean {
  const name = host.toLowerCase()
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z][a-z0-9-]*$/.test(name)) return false
  return !name.includes('github') && !name.split('.').includes('ghe')
}
