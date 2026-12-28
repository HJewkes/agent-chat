import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { installedClaudeVersion, trustRefusal } from '../agents/burndown/trust-gate.js'
import { VERIFIED_TRUST_RULE_VERSIONS } from '../agents/trust.js'

describe('trustRefusal by CLI version', () => {
  let world: string
  let repo: string
  let configDir: string

  beforeEach(() => {
    world = fs.mkdtempSync(path.join(os.tmpdir(), 'trust-gate-'))
    repo = path.join(fs.realpathSync(world), 'repo')
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true })
    configDir = path.join(world, 'config')
    fs.mkdirSync(configDir)
    fs.writeFileSync(
      path.join(configDir, '.claude.json'),
      JSON.stringify({ projects: { [repo]: { hasTrustDialogAccepted: true } } }),
    )
  })

  afterEach(() => fs.rmSync(world, { recursive: true, force: true }))

  const refusal = (version: string | undefined, env: NodeJS.ProcessEnv = {}) =>
    trustRefusal(repo, path.join(repo, '.worktrees', 'agent'), configDir, version, env)

  it.each(Object.keys(VERIFIED_TRUST_RULE_VERSIONS))(
    'accepts verified release %s under a trusted repo',
    version => {
      expect(refusal(version)).toBeUndefined()
    },
  )

  it('includes 2.1.289 among the verified releases', () => {
    expect(VERIFIED_TRUST_RULE_VERSIONS).toHaveProperty('2.1.289')
  })

  it('verifies 2.1.290 against 2.1.289', () => {
    expect(VERIFIED_TRUST_RULE_VERSIONS['2.1.290']).toBe('2.1.289')
    expect(refusal('2.1.290')).toBeUndefined()
  })

  it('verifies 2.1.291 against 2.1.290', () => {
    expect(VERIFIED_TRUST_RULE_VERSIONS['2.1.291']).toBe('2.1.290')
    expect(refusal('2.1.291')).toBeUndefined()
  })

  it('verifies 2.1.292 against 2.1.291', () => {
    expect(VERIFIED_TRUST_RULE_VERSIONS['2.1.292']).toBe('2.1.291')
    expect(refusal('2.1.292')).toBeUndefined()
  })

  it('verifies 2.1.296 against 2.1.295', () => {
    expect(VERIFIED_TRUST_RULE_VERSIONS['2.1.296']).toBe('2.1.295')
    expect(refusal('2.1.296')).toBeUndefined()
  })

  it('verifies 2.1.299 against 2.1.296', () => {
    expect(VERIFIED_TRUST_RULE_VERSIONS['2.1.299']).toBe('2.1.296')
    expect(refusal('2.1.299')).toBeUndefined()
  })

  it('verifies 2.1.300 against 2.1.299', () => {
    expect(VERIFIED_TRUST_RULE_VERSIONS['2.1.300']).toBe('2.1.299')
    expect(refusal('2.1.300')).toBeUndefined()
  })

  it('freezes the verified release map', () => {
    expect(Object.isFrozen(VERIFIED_TRUST_RULE_VERSIONS)).toBe(true)
  })

  it('refuses a verified release while CLAUDE_CODE_CUSTOM_OAUTH_URL is set', () => {
    expect(refusal('2.1.290', { CLAUDE_CODE_CUSTOM_OAUTH_URL: 'https://oauth.example.test' })).toMatch(
      /CLAUDE_CODE_CUSTOM_OAUTH_URL.*trust config file/,
    )
  })

  it.each([undefined, ''])('passes when CLAUDE_CODE_CUSTOM_OAUTH_URL is %j', value => {
    expect(refusal('2.1.290', { CLAUDE_CODE_CUSTOM_OAUTH_URL: value })).toBeUndefined()
  })

  it('refuses an unverified release, naming the verified set', () => {
    expect(refusal('2.1.293')).toContain(
      `installed Claude Code 2.1.293 is not one of ${Object.keys(VERIFIED_TRUST_RULE_VERSIONS).join(', ')}`,
    )
  })

  it('refuses a release newer than every verified one, naming the owner step that vets it', () => {
    const message = refusal('2.1.999')
    expect(message).toContain('node scripts/verify-trust-rule.mjs 2.1.999')
    expect(message).toContain('docs/trust-rule-versions.md')
    expect(message).toContain('VERIFIED_TRUST_RULE_VERSIONS')
  })

  it('accepts a release once it is vetted into the verified set', () => {
    expect(refusal(Object.keys(VERIFIED_TRUST_RULE_VERSIONS).at(-1))).toBeUndefined()
  })

  it('refuses when the version cannot be determined', () => {
    expect(refusal(undefined)).toContain('cannot determine the installed Claude Code version')
  })

  it('does not treat an inherited property name as a verified release', () => {
    expect(refusal('toString')).toContain('is not one of')
  })
})

describe('installedClaudeVersion', () => {
  let world: string

  beforeEach(() => {
    world = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-version-'))
    vi.stubEnv('AGENT_CHAT_CLAUDE', undefined)
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    fs.rmSync(world, { recursive: true, force: true })
  })

  const script = (content: string, ...segments: string[]): string => {
    const file = path.join(world, ...segments)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, content, { mode: 0o755 })
    return file
  }

  const executable = (...segments: string[]): string => script('#!/bin/sh\n', ...segments)

  /** A `claude` with these contents and no version in its realpath, as the `PATH` dir holding it. */
  const unversioned = (content: string): string => path.dirname(script(content, 'unversioned', 'claude'))

  /** A wrapper script named `claude`, whose realpath carries no version. */
  const wrapper = (): string => path.dirname(executable('wrapper', 'claude'))

  /** A native install: `claude` linking to `versions/<version>`. */
  const install = (version: string): string => {
    const bin = path.join(world, `install-${version}`)
    fs.mkdirSync(bin)
    fs.symlinkSync(executable('versions', version), path.join(bin, 'claude'))
    return bin
  }

  const onPath = (...dirs: string[]): void => {
    vi.stubEnv('PATH', dirs.join(path.delimiter))
  }

  it('reads the real version when a wrapper comes first on PATH', () => {
    onPath(wrapper(), install('2.1.300'))

    expect(installedClaudeVersion()).toBe('2.1.300')
  })

  it.each(['#!/bin/bash', '#!/usr/bin/env bash', '#!/usr/bin/env zsh'])(
    'looks past a wrapper starting %s',
    shebang => {
      onPath(unversioned(`${shebang}\nexec "$real" "$@"\n`), install('2.1.300'))

      expect(installedClaudeVersion()).toBe('2.1.300')
    },
  )

  it.each([
    ['a compiled binary', '\x7fELF\x02\x01'],
    ['a node script', '#!/usr/bin/env node\n'],
    ['a package-manager launcher', '#!/bin/sh\nexec node "$basedir/node_modules/pkg/cli.js" "$@"\n'],
    ['a script too long to read through', `#!/bin/sh\n${'#'.repeat(70_000)}\n`],
  ])('finds no version when %s comes ahead of a native install', (_kind, content) => {
    onPath(unversioned(content), install('2.1.300'))

    expect(installedClaudeVersion()).toBeUndefined()
  })

  it('finds no version when a wrapper hands on to an unidentified binary', () => {
    onPath(wrapper(), unversioned('\x7fELF'), install('2.1.300'))

    expect(installedClaudeVersion()).toBeUndefined()
  })

  it('finds no version when a wrapper is the only claude on PATH', () => {
    onPath(wrapper())

    expect(installedClaudeVersion()).toBeUndefined()
  })

  it('reads the first install when PATH has no wrapper', () => {
    onPath(install('2.1.300'), install('2.1.299'))

    expect(installedClaudeVersion()).toBe('2.1.300')
  })

  it('reads the override ahead of PATH', () => {
    onPath(install('2.1.300'))
    vi.stubEnv('AGENT_CHAT_CLAUDE', path.join(install('2.1.299'), 'claude'))

    expect(installedClaudeVersion()).toBe('2.1.299')
  })

  it('finds no version when the override carries none, since the spawn would run it', () => {
    onPath(install('2.1.300'))
    vi.stubEnv('AGENT_CHAT_CLAUDE', path.join(wrapper(), 'claude'))

    expect(installedClaudeVersion()).toBeUndefined()
  })
})
