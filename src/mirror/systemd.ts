import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import type { LaunchctlResult } from './launchd.js'
import type { RenderedUnits } from './systemd-unit.js'

/** Injected so tests never touch the real systemd user manager; takes the args after `systemctl`. */
export type Systemctl = (args: string[]) => LaunchctlResult

export const systemSystemctl: Systemctl = args => {
  const result = spawnSync('systemctl', args, { encoding: 'utf8' })
  const stderr = result.stderr ?? result.error?.message ?? ''
  return { code: result.status ?? 1, stdout: result.stdout ?? '', stderr }
}

export interface UnitControl {
  systemctl: Systemctl
  dryRun: boolean
  /** `$XDG_CONFIG_HOME/systemd/user`, where the user manager reads units. */
  unitDir: string
}

interface UnitFile {
  file: string
  text: string
}

/** The timer drives a scheduled job, so it is the unit enabled; a kept-alive job enables its service. */
const primaryUnit = (units: RenderedUnits): string =>
  `${units.name}.${units.timer === undefined ? 'service' : 'timer'}`

function unitFiles(control: UnitControl, units: RenderedUnits): UnitFile[] {
  const service = { file: path.join(control.unitDir, `${units.name}.service`), text: units.service }
  if (units.timer === undefined) return [service]
  return [service, { file: path.join(control.unitDir, `${units.name}.timer`), text: units.timer }]
}

function run(control: UnitControl, args: string[], lines: string[]): LaunchctlResult {
  const full = ['--user', ...args]
  lines.push(`systemctl ${full.join(' ')}`)
  if (control.dryRun) return { code: 0, stdout: '', stderr: '' }
  const result = control.systemctl(full)
  if (result.code !== 0) lines.push(`  exit ${result.code}: ${result.stderr.trim()}`)
  return result
}

type WriteOutcome = 'unchanged' | 'write' | 'rewrite'

function writeUnit(unit: UnitFile, dryRun: boolean, lines: string[]): WriteOutcome {
  const current = fs.existsSync(unit.file) ? fs.readFileSync(unit.file, 'utf8') : null
  if (current === unit.text) return 'unchanged'
  const outcome = current === null ? 'write' : 'rewrite'
  lines.push(`${outcome} ${unit.file}`)
  if (dryRun) return outcome
  fs.mkdirSync(path.dirname(unit.file), { recursive: true })
  fs.writeFileSync(unit.file, unit.text, { mode: 0o644 })
  return outcome
}

/** Writes changed units, reloads the manager, enables and starts the primary unit, restarting it if rewritten. */
export function installUnits(
  control: UnitControl,
  units: RenderedUnits,
  logDir: string,
): { ok: boolean; lines: string[] } {
  const lines: string[] = []
  const outcomes = unitFiles(control, units).map(unit => writeUnit(unit, control.dryRun, lines))
  if (!control.dryRun) fs.mkdirSync(logDir, { recursive: true })
  if (run(control, ['daemon-reload'], lines).code !== 0) return { ok: false, lines }
  const primary = primaryUnit(units)
  if (run(control, ['enable', '--now', primary], lines).code !== 0) return { ok: false, lines }
  if (!outcomes.includes('rewrite')) return { ok: true, lines }
  return { ok: run(control, ['restart', primary], lines).code === 0, lines }
}

const RUNNING_STATES = new Set(['active', 'activating', 'deactivating', 'reloading', 'refreshing'])

/** systemctl fails on a unit it does not know, so a failed call is asked about before it counts. */
function isAbsent(control: UnitControl, unit: string): boolean {
  const shown = showUnit(control, unit)
  if (!shown.ok || shown.props.LoadState !== 'not-found') return false
  return !RUNNING_STATES.has(shown.props.ActiveState ?? '')
}

/** True when `verb` succeeded on `unit`, or had nothing to act on because the unit is not installed. */
function takeDown(control: UnitControl, verb: string[], unit: string, lines: string[]): boolean {
  if (run(control, [...verb, unit], lines).code === 0) return true
  if (!isAbsent(control, unit)) return false
  lines.push(`  ${unit} is not installed`)
  return true
}

/**
 * Disables the primary unit, stops the service, removes the unit files and reloads the manager.
 * Stopping a timer leaves the tick it started running, so the service gets its own stop. A failed
 * call keeps the files, since systemctl needs them for the retry.
 */
export function uninstallUnits(control: UnitControl, units: RenderedUnits): { ok: boolean; lines: string[] } {
  const lines: string[] = []
  const disabled = takeDown(control, ['disable', '--now'], primaryUnit(units), lines)
  const stopped = takeDown(control, ['stop'], `${units.name}.service`, lines)
  if (!disabled || !stopped)
    return { ok: false, lines: [...lines, 'unit files kept; fix the error and rerun'] }
  const present = unitFiles(control, units).filter(unit => fs.existsSync(unit.file))
  if (present.length === 0) lines.push('no unit files')
  for (const unit of present) {
    lines.push(`remove ${unit.file}`)
    if (!control.dryRun) fs.rmSync(unit.file, { force: true })
  }
  return { ok: run(control, ['daemon-reload'], lines).code === 0, lines }
}

const SHOWN = ['LoadState', 'ActiveState', 'SubState', 'NextElapseUSecRealtime'] as const

type ShownUnit = { ok: true; props: Record<string, string> } | { ok: false; error: string }

function showUnit(control: UnitControl, unit: string): ShownUnit {
  const shown = control.systemctl(['--user', 'show', unit, `--property=${SHOWN.join(',')}`])
  if (shown.code !== 0) return { ok: false, error: `exit ${shown.code}: ${shown.stderr.trim()}` }
  const props: Record<string, string> = {}
  for (const line of shown.stdout.split('\n')) {
    const eq = line.indexOf('=')
    if (eq > 0) props[line.slice(0, eq)] = line.slice(eq + 1)
  }
  return { ok: true, props }
}

/** One line per unit: `systemd <unit> active (waiting), next <time>`, `not loaded`, or `show failed, <why>`. */
export function unitStatus(control: UnitControl, units: RenderedUnits): string[] {
  return unitFiles(control, units).map(({ file }) => {
    const unit = path.basename(file)
    const shown = showUnit(control, unit)
    if (!shown.ok) return `systemd ${unit} show failed, ${shown.error}`
    const { props } = shown
    if (props.LoadState === undefined || props.LoadState === 'not-found') return `systemd ${unit} not loaded`
    const next = props.NextElapseUSecRealtime ? `, next ${props.NextElapseUSecRealtime}` : ''
    return `systemd ${unit} ${props.ActiveState} (${props.SubState})${next}`
  })
}
