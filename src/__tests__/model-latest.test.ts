import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { LATEST_MODELS, latestOfClass } from '../agents/models.js'
import { loadProfile } from '../agents/profiles.js'
import { adoptedProfile } from '../agents/teleport-config.js'

const dirs: string[] = []

function load(body: Record<string, unknown>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'model-pin-'))
  dirs.push(dir)
  const base = { model: 'claude-opus-5-5', allowedTools: ['Read'], isolation: 'none', surface: 'headless' }
  fs.writeFileSync(path.join(dir, 'p.json'), JSON.stringify({ ...base, ...body }))
  return loadProfile('p', dir)
}

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

describe('latestOfClass (CC-1791)', () => {
  it.each([
    ['claude-opus-5-5', LATEST_MODELS.opus],
    ['claude-opus-5', LATEST_MODELS.opus],
    ['claude-opus-4-6', LATEST_MODELS.opus],
    ['claude-sonnet-5-5', LATEST_MODELS.sonnet],
    ['claude-haiku-4-5-20251001', LATEST_MODELS.haiku],
    ['claude-fable-5', LATEST_MODELS.fable],
    ['claude-opus-5-5[1m]', `${LATEST_MODELS.opus}[1m]`],
  ])('raises %s to %s', (older, latest) => {
    expect(latestOfClass(older)).toBe(latest)
  })

  it.each([
    'opus',
    'sonnet[1m]',
    'fable',
    '',
    LATEST_MODELS.opus,
    'claude-opus-5-7',
    'claude-opus-6',
    'claude-mystery-1',
    'vendor.claude-opus-5-5',
  ])('leaves %j as it is', model => {
    expect(latestOfClass(model)).toBe(model)
  })
})

describe('the modelPinned profile field', () => {
  it('loads with the profile and draws no unknown-key warning', () => {
    const profile = load({ modelPinned: true })
    expect(profile).toMatchObject({ modelPinned: true, model: 'claude-opus-5-5' })
    expect(profile).not.toHaveProperty('warnings')
  })

  it('refuses a value that is not a boolean', () => {
    expect(load({ modelPinned: 'yes' })).toMatchObject({
      error: expect.stringMatching(/"modelPinned" must be true or false/),
    })
  })
})

describe('the model an adopted session continues on', () => {
  const pin = { model: 'claude-opus-5-5[1m]', pinned: true }
  const unpinned = { model: 'claude-opus-5-5', pinned: false }

  it.each([
    [
      'an explicit model over everything',
      { explicit: 'claude-opus-4-6', recorded: pin, seen: 'sonnet' },
      'claude-opus-4-6',
    ],
    ['the pin when nothing was seen', { recorded: pin }, pin.model],
    ['the pin when seen on it, dated', { recorded: pin, seen: 'claude-opus-5-5-20260101' }, pin.model],
    [
      'the seen model once it differs from the pin',
      { recorded: pin, seen: 'claude-sonnet-5-5' },
      LATEST_MODELS.sonnet,
    ],
    [
      'a pinned alias while on its class',
      { recorded: { model: 'opus', pinned: true }, seen: 'claude-opus-5-5' },
      'opus',
    ],
    [
      'the seen model once off a pinned alias',
      { recorded: { model: 'sonnet', pinned: true }, seen: 'claude-opus-5-6' },
      'claude-opus-5-6',
    ],
    ['the recorded model raised when unpinned', { recorded: unpinned }, LATEST_MODELS.opus],
    ['the seen model raised when nothing is recorded', { seen: 'claude-opus-5-5' }, LATEST_MODELS.opus],
    ['the harness default when nothing is known', {}, ''],
  ])('is %s', (_scenario, sources, model) => {
    expect(adoptedProfile(sources).model).toBe(model)
  })
})
