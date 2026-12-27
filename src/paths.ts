import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * Deliberately short. Unix socket paths cap near 104 bytes on macOS, which rules
 * out putting the socket next to a project or in a session scratchpad.
 */
export const home = (): string => process.env.AGENT_CHAT_HOME ?? path.join(os.homedir(), '.agent-chat')

export const socketPath = (): string => path.join(home(), 'chat.sock')

export const logPath = (): string => path.join(home(), 'broker.log')

/** Diagnostic only. `service status` answers "is it running" from the socket, never from this. */
export const pidPath = (): string => path.join(home(), 'broker.pid')

/** Expiry in epoch ms written by `service stop --hold`; a broker refuses to start before it. */
export const holdPath = (): string => path.join(home(), 'broker.hold')

/** `{token, pid, until}` written by `service restart`; only the broker it starts may bind before `until`. */
export const restartLockPath = (): string => path.join(home(), 'broker.restart-lock')

/** `{port, version, started}` — what `restart` reads to reuse the port it was on. */
export const metaPath = (): string => path.join(home(), 'broker.meta.json')

/**
 * Shared secret for the loopback HTTP surface, written 0600 alongside the socket.
 * The unix socket is 0600 so the trust boundary is the OS account; a loopback TCP
 * port is reachable by any local user, which is strictly weaker. This restores parity.
 */
export const tokenPath = (): string => path.join(home(), 'ui.token')

/** CC-1063: the broker's per-host launcher secrets, one 0600 file per configured machine. */
export const launcherKeysDir = (): string => path.join(home(), 'launcher-keys')

/** The host name becomes a file name, so anything path-like is refused rather than resolved. */
export const launcherKeyPath = (host: string): string => {
  if (!/^[a-z0-9.-]+$/i.test(host) || /^\.+$/.test(host)) throw new Error(`not a launcher host name: ${host}`)
  return path.join(launcherKeysDir(), `${host.toLowerCase()}.key`)
}

/** CC-1646: destination alias -> host name for hosts provisioned with `host key-new`. */
export const launcherAliasesPath = (): string => path.join(launcherKeysDir(), 'aliases.json')

/** The launcher machine's own copy of its secret, copied there out of band by the owner. */
export const ownLauncherKeyPath = (): string => path.join(home(), 'launcher.key')

/**
 * Built dashboard assets, served by the broker rather than by a separate dev server.
 *
 * Anchored on the package root and then `dist/`, for the same reason `cliEntry`
 * below is: `packageRoot()` is already the repo root from either tree, so the
 * `dist` segment has to be spelled out. Without it this resolved to
 * `<repo>/dashboard`, which nothing has ever written — `/ui` served the "not
 * built" placeholder and `doctor` reported the dashboard missing while
 * `dist/dashboard/index.html` sat on disk.
 */
export const dashboardDir = (): string => path.join(packageRoot(), 'dist', 'dashboard')

/**
 * Per-agent working state for agent teams: launch plan, mcp config, isolation
 * handle. The event log stays the source of truth for identity — these are
 * artifacts of a running process, not a parallel store of who exists.
 */
export const agentsDir = (): string => path.join(home(), 'agents')

export const agentDir = (agentId: string): string => path.join(agentsDir(), agentId)

/** Per-Codex-process state, keyed by the Codex pid that its MCP children and hooks share (CC-1509). */
export const codexHostDir = (hostPid: number): string => path.join(home(), 'codex-hosts', String(hostPid))

/**
 * State of one agent-chat MCP server under a Codex no `codex run` supervises. Codex starts one
 * server per thread, so this keeps threads apart that share a Codex pid (CC-1765).
 */
export const codexThreadDir = (mcpPid: number): string => path.join(home(), 'codex-threads', String(mcpPid))

/** What a supervised Codex left undelivered, kept for the next `codex run` under that name (CC-1683). */
export const codexPendingDir = (name: string): string => path.join(home(), 'codex-pending', name)

/** User-defined agent profiles, layered over the four builtins. */
export const profilesDir = (): string => path.join(home(), 'profiles')

/**
 * Generic agent-lifecycle hook registrations (CC-71) — `{ on_spawn?: string[],
 * on_complete?: string[] }`, each entry a shell command invoked with the event
 * payload as JSON on stdin. Mirrors Claude Code's own `settings.json` hooks
 * convention. This file names no specific consumer; active-work (or anything
 * else) registers itself here without agent-chat's source ever knowing it exists.
 */
export const hooksPath = (): string => path.join(home(), 'hooks.json')

/**
 * User-editable settings: the agent-slot cap (`agentSlots`), the per-repo worktree cap (`worktreeBudget`)
 * and the per-repo reviewer worktree cap (`reviewerWorktreeBudget`).
 */
export const configPath = (): string => path.join(home(), 'config.json')

/** `agent-chat gh-write`'s machine-wide lock (a directory) and the time the next write may start. */
export const ghWriteLockPath = (): string => path.join(home(), 'gh-write.lock')

/** CC-406: one directory per held full-suite test slot, see `suite-slots.ts`. */
export const suiteSlotsDir = (): string => path.join(home(), 'suite-slots')

export const ghWriteStampPath = (): string => path.join(home(), 'gh-write.stamp.json')

/** The launchd label for `agent-chat mirror`; the plist and every `launchctl` call use it. */
export const MIRROR_LABEL = 'dev.hjewkes.agent-chat-mirror'

/** Homeserver, owner and room for `agent-chat mirror`; 0600 but holds no secret. */
export const mirrorConfigPath = (): string => path.join(home(), 'mirror.json')

/** `EDGE1_AS_TOKEN=...`, 0600. Only `agent-chat mirror run` reads it; nothing copies it into env or the plist. */
export const mirrorEnvPath = (): string => path.join(home(), 'mirror.env')

/** The mirror's own sqlite state (posted items, cursors), separate from `events.db`. */
export const mirrorStatePath = (): string => path.join(home(), 'mirror.db')

/** Rewritten every few seconds by a running mirror; `doctor` and `mirror status` read it. */
export const mirrorStatusPath = (): string => path.join(home(), 'mirror.status.json')

/** launchd reads agents from the real home, so this ignores `AGENT_CHAT_HOME`. */
export const mirrorPlistPath = (): string =>
  path.join(os.homedir(), 'Library', 'LaunchAgents', `${MIRROR_LABEL}.plist`)

export const mirrorLogDir = (): string => path.join(os.homedir(), 'Library', 'Logs', 'agent-chat-mirror')

/** The owner's private leak-guard deny-list (CC-265), hand-edited, 0600, never in any repo. */
export const denylistPath = (): string => path.join(home(), 'private-denylist.json')

/** The `core.hooksPath` every spawned agent's git runs with; rewritten at each spawn (CC-268). */
export const gitHooksDir = (): string => path.join(home(), 'git-hooks')

/** CC-1644: one 0600 key per launch, under the protected hooks root, that gh-write signs its gh calls with. */
export const ghWriteKeysDir = (): string => path.join(gitHooksDir(), 'gh-write-keys')

/** Holds the `gh` every spawned agent finds first on its PATH (CC-395). */
export const ghShimDir = (): string => path.join(home(), 'gh-shim')

/** The burndown claim ledger: which task each tick-spawned agent holds, and in what phase. */
export const burndownLedgerPath = (): string => path.join(home(), 'burndown.json')

/** CC-931: holds the tick owes on runs it registered, retried each tick until Shepherd takes them. */
export const burndownOwedHoldsPath = (): string => path.join(home(), 'burndown-owed-holds.json')

/** The burndown tick's heartbeat and consecutive-failure count; agent-chat writes it, titan-factory reads it. */
export const burndownTickStatusPath = (): string => path.join(home(), 'burndown-status.json')

/** One JSON summary row per burndown tick, appended; `burndown dispatch-stats` reads it (schema in tick-summary.ts). */
export const burndownTicksPath = (): string => path.join(home(), 'burndown-ticks.jsonl')

/** CC-1193: one decision record per real tick and the ledgers they read, for the dispatch-workflow shadow diff. */
export const burndownShadowDir = (): string => path.join(home(), 'burndown-shadow')

/** Per-account reserve and ceiling for `agent-chat burndown`; the design's defaults apply when absent. */
export const burndownConfigPath = (): string => path.join(home(), 'burndown.config.json')

/** CC-955: per-seat settings and presets layered over `burndownConfigPath`, which is never rewritten. */
export const burndownSettingsPath = (): string => path.join(home(), 'burndown.settings.json')

/** CC-955: one time-boxed patch over the settings; ignored once its `expiresAt` has passed. */
export const burndownOverridePath = (): string => path.join(home(), 'burndown.override.json')

/** CC-955: one `{at, by, verb, before, after}` row per settings change, appended. */
export const burndownSettingsLogPath = (): string => path.join(home(), 'burndown.settings.log.jsonl')

/** Present means `burndown tick` spawns nothing; written by `burndown pause`, removed by `burndown resume`. */
export const burndownPausePath = (): string => path.join(home(), 'burndown.paused')

/** CC-957: an operator HOLD as JSON `{by, since, reason}`, which `machine status` reports while it exists. */
export const operatorHoldPath = (): string => path.join(home(), 'operator.hold')

/** The launchd label for `agent-chat burndown tick --once`; the plist and every `launchctl` call use it. */
export const BURNDOWN_LABEL = 'dev.hjewkes.agent-chat-burndown'

/** launchd reads agents from the real home, so this ignores `AGENT_CHAT_HOME`. */
export const burndownPlistPath = (): string =>
  path.join(os.homedir(), 'Library', 'LaunchAgents', `${BURNDOWN_LABEL}.plist`)

export const burndownLogDir = (): string => path.join(os.homedir(), 'Library', 'Logs', 'agent-chat-burndown')

/** The launchd label for `agent-chat seats watchdog` (CC-203). */
export const WATCHDOG_LABEL = 'dev.hjewkes.agent-chat-seat-watchdog'

/** launchd reads agents from the real home, so this ignores `AGENT_CHAT_HOME`. */
export const watchdogPlistPath = (): string =>
  path.join(os.homedir(), 'Library', 'LaunchAgents', `${WATCHDOG_LABEL}.plist`)

export const watchdogLogDir = (): string =>
  path.join(os.homedir(), 'Library', 'Logs', 'agent-chat-seat-watchdog')

/** The launchd label for `agent-chat seats held-relay`. */
export const HELD_RELAY_LABEL = 'dev.hjewkes.agent-chat-held-relay'

/** launchd reads agents from the real home, so this ignores `AGENT_CHAT_HOME`. */
export const heldRelayPlistPath = (): string =>
  path.join(os.homedir(), 'Library', 'LaunchAgents', `${HELD_RELAY_LABEL}.plist`)

export const heldRelayLogDir = (): string =>
  path.join(os.homedir(), 'Library', 'Logs', 'agent-chat-held-relay')

/** The systemd user manager reads units from here (CC-816); like launchd's, it ignores `AGENT_CHAT_HOME`. */
export const systemdUserUnitDir = (): string =>
  path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'systemd', 'user')

/** A Linux job's log dir under the XDG state dir, as active-work's unit logs; `name` is the unit name. */
export const linuxJobLogDir = (name: string): string =>
  path.join(process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state'), name)

/** CC-1661: seat-watch's one JSONL file per seat. */
export const seatWatchDir = (): string => path.join(linuxJobLogDir('agent-chat'), 'seat-watch')

/** The package root, reached identically from `dist/paths.js` and `src/paths.ts`. */
const packageRoot = (): string => path.dirname(path.dirname(fileURLToPath(import.meta.url)))

/**
 * Always the built `dist/cli.js`, whether we are running from `dist/` or `src/`.
 *
 * Resolving relative to our own directory looked right and was wrong: from a
 * source-tree run it produced `src/cli.js`, which has never existed. The source
 * tree is not a runnable target either — our internal imports use the TS-ESM
 * `.js` specifier convention (`./broker/index.js`) and Node's type stripping
 * does not rewrite those back to `.ts`, so `node src/cli.ts` dies on the first
 * relative import. `dist/` is the only entry that runs; anchoring on the package
 * root reaches it from both trees.
 *
 * The cost is that a spawn from a source checkout runs whatever `npm run build`
 * last produced, so a stale `dist/` launches stale agents.
 */
export const cliEntry = (): string => path.join(packageRoot(), 'dist', 'cli.js')

/**
 * The compiled tree the running process was loaded from.
 *
 * Exported so staleness can be measured against it (CC-57) — the cost noted
 * just above is only payable if something can see it coming.
 */
export const distDir = (): string => path.join(packageRoot(), 'dist')

/**
 * 7600 is clear on this machine and inside the house 7xxx band: active-work holds
 * 7400, voltras 7723, brain 7800. Loopback only, always.
 */
export const DEFAULT_PORT = 7600

const portFrom = (raw: string | undefined, fallback: number): number => {
  if (!raw) return fallback
  const parsed = Number.parseInt(raw, 10)
  // A typo'd override silently binding a random port is worse than ignoring it.
  return Number.isInteger(parsed) && parsed > 0 && parsed < 65536 ? parsed : fallback
}

export const defaultPort = (): number => portFrom(process.env.AGENT_CHAT_PORT, DEFAULT_PORT)

/** The active-work daemon the spawn briefing asks for related context (CC-101). */
export const ACTIVE_WORK_PORT = 7400

export const activeWorkPort = (): number =>
  portFrom(process.env.AGENT_CHAT_ACTIVE_WORK_PORT, ACTIVE_WORK_PORT)

/** One line per seat tool hook (CC-1056) that failed and was swallowed. */
export const seatHookLogPath = (): string => path.join(home(), 'seat-hook.log')

/** One line per time the PreToolUse leak guard allowed a call because it crashed (CC-371). */
export const leakGuardLogPath = (): string => path.join(home(), 'leak-guard.log')
