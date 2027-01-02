import { isInteractiveSurface, SURFACE_NAMES, type AgentIdentity, type SurfaceName } from '../protocol.js'
import { chooseSurface } from './surface-resolution.js'
import type { TeleportSubject } from './teleport.js'
import type { AgentProfile } from './types.js'
import { atLatestModel, isSameModel } from './models.js'

/** The surface a remote caller that never reported its OS gets, as before CC-951. */
const LEGACY_SURFACE: SurfaceName = 'iterm-tab'

const PLATFORMS: readonly NodeJS.Platform[] = [
  'aix',
  'android',
  'cygwin',
  'darwin',
  'freebsd',
  'haiku',
  'linux',
  'netbsd',
  'openbsd',
  'sunos',
  'win32',
]

/** CC-951: a platform a caller reported over the wire, or undefined when it is not one. */
export const asPlatform = (value: unknown): NodeJS.Platform | undefined =>
  PLATFORMS.find(platform => platform === value)

const isSurfaceName = (value: string): value is SurfaceName =>
  (SURFACE_NAMES as readonly string[]).includes(value)

/**
 * A descendant of an ordinary human-started session, which has no profile to
 * copy: empty `model` and empty `allowedTools` mean INHERIT in `buildLaunchPlan`
 * — the model the session is observably running on, and the permission posture
 * the human's own settings give it. Emitting flags here would not reproduce the
 * session's configuration, it would invent one and call it continuity. Its
 * `surface` is a placeholder; `teleportConfig` chooses the real one.
 */
export const inheritedProfile = (model: string | undefined, pinned = false): AgentProfile => ({
  name: 'inherited',
  description: 'the configuration the predecessor session was already running under',
  model: model ?? '',
  ...(pinned ? { modelPinned: true } : {}),
  allowedTools: [],
  isolation: 'none',
  surface: LEGACY_SURFACE,
  role: 'coordinator',
  promptPrelude: '',
})

/**
 * Which account this session is on: what it is observably running under now,
 * falling back to what its spawn row recorded (CC-100).
 *
 * Observed first because it is the live fact — a session that came back through a
 * mode switch or a previous teleport is authoritative about its own environment,
 * and a spawn row several generations old is not.
 */
export const accountOf = (subject: TeleportSubject, identity: AgentIdentity): string | undefined =>
  subject.configDir ?? identity.configDir

export interface TeleportConfigInput {
  identity: AgentIdentity
  subject: TeleportSubject
  model?: string | undefined
  /** An adopted session's {@link AdoptedModelSources}, read by the caller: only it knows whose host the session is on. */
  recorded?: RecordedModel | undefined
  seenModel?: (() => string | undefined) | undefined
  /** An explicit surface from the caller: refused, never replaced, when the destination cannot run it. */
  requested?: SurfaceName | undefined
  /** The seat file's surface for the destination machine. */
  seatSurface?: SurfaceName | undefined
  /** The destination's OS; undefined only for a remote caller too old to report it. */
  platform: NodeJS.Platform | undefined
  /** CC-1203: the drift-checked load; required, so no caller falls back to an unchecked `loadProfile`. */
  loadProfile: (name: string) => AgentProfile | { error: string }
}

export interface TeleportConfig {
  profile: AgentProfile
  surface: SurfaceName
  /** A human can see the predecessor, so it gets a countdown to veto in. */
  visible: boolean
  /** The surface was asked for, so the successor opens fresh rather than in the predecessor's pane. */
  requested: boolean
}

/**
 * The descendant's launch configuration. A spawned agent keeps its recorded
 * profile; an adopted session, which never had a launch plan, gets the harness's
 * defaults plus the model it is observably running on. The surface follows the
 * CC-951 rule for the destination's OS, so a mac-only record never lands a linux
 * host on iTerm.
 */
export function teleportConfig(input: TeleportConfigInput): TeleportConfig | { error: string } {
  const base = baseConfig(input)
  if ('error' in base) return base
  const surface = surfaceFor(input, base.recorded)
  if ('error' in surface) return surface
  return {
    profile: base.profile,
    surface: surface.surface,
    // An adopted session has no record, and it lives in a terminal.
    visible: base.recorded === undefined || isInteractiveSurface(base.recorded),
    requested: input.requested !== undefined,
  }
}

/** The model on an adopted session's spawn row, and whether a teleport named it on purpose. */
export interface RecordedModel {
  model: string
  pinned: boolean
}

export const recordedModel = (meta: Record<string, string>): RecordedModel | undefined =>
  meta.model ? { model: meta.model, pinned: meta.model_pinned === 'true' } : undefined

export interface AdoptedModelSources {
  /** The `model` this request names. */
  explicit?: string | undefined
  recorded?: RecordedModel | undefined
  /** What the session was last seen running on, which a `/model` switch changes. */
  seen?: string | undefined
}

/**
 * CC-1791: the one decision on what a hand-started session continues on, for a teleport and a resume,
 * here or on another host. A named model wins. The recorded one, pin included, holds until the
 * session is seen on another; then the seen one wins. Only a named or pinned model is not raised.
 */
export function adoptedProfile({ explicit, recorded, seen }: AdoptedModelSources): AgentProfile {
  if (explicit !== undefined) return inheritedProfile(explicit, true)
  if (recorded !== undefined && (seen === undefined || isSameModel(recorded.model, seen)))
    return atLatestModel(inheritedProfile(recorded.model, recorded.pinned))
  return atLatestModel(inheritedProfile(seen))
}

function baseConfig(
  input: TeleportConfigInput,
): { profile: AgentProfile; recorded: SurfaceName | undefined } | { error: string } {
  const { identity, recorded, seenModel, loadProfile } = input
  const model = input.model || undefined
  if (identity.origin === 'adopted') {
    const profile = adoptedProfile({ explicit: model, recorded, seen: seenModel?.() })
    return { profile, recorded: undefined }
  }
  const profile = loadProfile(identity.profile)
  if ('error' in profile) return { error: `cannot reload profile "${identity.profile}": ${profile.error}` }
  return {
    profile: model === undefined ? profile : { ...profile, model },
    recorded: isSurfaceName(identity.surface) ? identity.surface : profile.surface,
  }
}

function surfaceFor(
  input: TeleportConfigInput,
  recorded: SurfaceName | undefined,
): { surface: SurfaceName } | { error: string } {
  const { requested, platform } = input
  if (platform === undefined) return { surface: requested ?? recorded ?? LEGACY_SURFACE }
  const choice = chooseSurface({ requested, seatSurface: input.seatSurface, recorded, platform })
  return choice.ok
    ? { surface: choice.surface }
    : { error: `surface "${requested}" refused: ${choice.reason}` }
}
