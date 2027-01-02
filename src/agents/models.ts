import { logEvent } from '../broker/log.js'

/**
 * CC-1791: the newest full model ID of each class, and the only place they are written down.
 * Update a row when a new model ships; nothing discovers it.
 */
export const LATEST_MODELS = {
  fable: 'claude-fable-5-2',
  opus: 'claude-opus-5-6',
  sonnet: 'claude-sonnet-5-6',
  haiku: 'claude-haiku-5-5',
} as const

/** `claude-<class>-<major>[-<minor>][-<date>][[1m]]`; an alias or any other spelling does not match. */
const FULL_ID = /^claude-(fable|opus|sonnet|haiku)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?(\[[^\]]*\])?$/

const rank = (major = '0', minor = '0'): number => Number(major) * 100 + Number(minor)

/** An older full ID raised to its class's newest, keeping a `[1m]` suffix; anything else unchanged. */
export function latestOfClass(model: string): string {
  const named = FULL_ID.exec(model)
  if (named === null) return model
  const [, family, major, minor, suffix = ''] = named
  const latest = LATEST_MODELS[family as keyof typeof LATEST_MODELS]
  const newest = FULL_ID.exec(latest)!
  return rank(major, minor) < rank(newest[2], newest[3]) ? `${latest}${suffix}` : model
}

/** A transcript may add a date to the launched ID and never shows its `[1m]` suffix. */
const bareModel = (model: string): string => model.replace(/\[[^\]]*\]$/, '').replace(/-\d{8}$/, '')

/** Whether a session launched on `launched` and seen on `seen` has kept its model; an alias covers its class. */
export function isSameModel(launched: string, seen: string): boolean {
  const bare = bareModel(launched)
  return bare === bareModel(seen) || bare === FULL_ID.exec(seen)?.[1]
}

/** {@link latestOfClass} for a launch, logging a raise. */
export function raisedModel(model: string): string {
  const latest = latestOfClass(model)
  if (latest !== model) logEvent('model_raised', { message: `model ${model} -> ${latest} (latest of class)` })
  return latest
}

/** The profile a launch runs: on the latest model of its class, unless the profile pins its own. */
export function atLatestModel<T extends { model: string; modelPinned?: boolean }>(profile: T): T {
  return profile.modelPinned === true ? profile : { ...profile, model: raisedModel(profile.model) }
}
