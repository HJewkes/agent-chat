import { describe, expect, it } from 'vitest'
import { checkCommand, REASONS, type GuardContext } from '../leak-guard/pretool.js'
import { findPathPrimaries } from '../leak-guard/run-wrappers.js'
import { parseShell } from '../leak-guard/shell-words.js'

const ctx: GuardContext = {
  terms: { kind: 'ok', rules: [] },
  cwd: '/work',
  env: {},
  protectedPaths: [],
  readFile: () => undefined,
  readAlias: () => undefined,
  readIncludedHooksPath: () => false,
}

const FIND = "find . -name a -not -path '*/node_modules/*'"

describe("find's -path and -ipath primaries are not a use of zsh's path (CC-1761)", () => {
  it.each([
    FIND,
    'find . -path "*widget-config*" -not -path "*/node_modules/*"',
    "find . -type f -not -ipath '*/Build/*'",
    "find . \\( -path '*/a/*' -o -ipath '*/b/*' \\) -prune -o -print",
    'find . -path "$ROOT/*" -print',
    "find . -path '*/src/*' -exec grep -l foo {} +",
    `if ${FIND}; then echo yes; fi`,
    `${FIND} | head; git status`,
    `bash -c "find . -path '*/src/*'"`,
  ])('allows %s', command => {
    expect(checkCommand(command, ctx)).toBeUndefined()
  })

  const pathUses = [
    'path=(/x $path); git push',
    'path=/x; git push',
    'read path; git push',
    'read -A path; git push',
    'print -vpath /x; git push',
    'print -vpath "*"',
  ]
  it.each([
    ...pathUses,
    ...pathUses.map(use => `${FIND}; ${use}`),
    ...pathUses.map(use => `${use}; ${FIND}`),
  ])('denies a real use of path, alone or beside a harmless find: %s', command => {
    expect(checkCommand(command, ctx)).toBe(REASONS.searchPathEnv)
  })

  it.each([
    "find . -path=x -name '*'",
    "find . -vpath x -name '*'",
    "find . path -name '*'",
    "find . -path path -name '*'",
    "find . -name -path -name '*'",
    "find path=/x -path '*'",
  ])('denies a find word that is not one of the two primaries: %s', command => {
    expect(checkCommand(command, ctx)).toBe(REASONS.searchPathEnv)
  })

  it.each([
    "print -path '*'",
    "read -path '*'",
    "typeset -ipath '*'",
    "myfind . -path '*'",
    "./find . -path '*'",
    "eval find . -path '*'",
  ])('denies the same words under any command word but a literal find: %s', command => {
    expect(checkCommand(command, ctx)).toBe(REASONS.searchPathEnv)
  })

  it.each(["$X . -path '*'", "f$X . -path '*'", "$(echo find) . -path '*'", '"$X" . -path x; git push'])(
    'denies a command word the shell expands: %s',
    command => {
      expect(checkCommand(command, ctx)).toBeDefined()
    },
  )

  it.each([
    "find() { print $1 /x; }; find -path '*'",
    "function find { print $1 /x; }; find -path '*'",
    "alias find=print; find -path '*'",
    `alias find=print; bash -c "find -path '*'"`,
  ])('denies a find the line may redefine: %s', command => {
    expect(checkCommand(command, ctx)).toBe(REASONS.searchPathEnv)
  })

  it.each(['-exec', '-execdir', '-ok', '-okdir'])('keeps every check on the words of %s', action => {
    const push = `${action} git push --no-verify \\;`
    expect(checkCommand(`find . ${push}`, ctx)).toBe(REASONS.noVerify)
    expect(checkCommand(`${FIND} ${push}`, ctx)).toBe(REASONS.noVerify)
    expect(checkCommand(`${FIND}; find . ${push}`, ctx)).toBe(REASONS.noVerify)
    for (const word of ['-path', '-ipath', '-vpath', 'path', 'path=/x'])
      expect(checkCommand(`${FIND} ${action} print ${word} \\;`, ctx)).toBe(REASONS.searchPathEnv)
  })

  it.each(["find . $X print -path '*'", 'find . -name $X -path x; git status', "find ~/x -path '*'"])(
    'denies -path after a word that may expand to -exec: %s',
    command => {
      expect(checkCommand(command, ctx)).toBe(REASONS.searchPathEnv)
    },
  )

  it.each(['-exec', '-execdir', '-ok', '-okdir'])(
    'denies -path in a %s clause with no terminator',
    action => {
      expect(checkCommand(`${FIND} ${action} print -path`, ctx)).toBe(REASONS.searchPathEnv)
    },
  )

  it.each([
    ["find . -path '*a*' -o -ipath '*b*'", [2, 5]],
    ["find . -name -path -path '*a*'", [4]],
    ["find . -path '*a*' -exec print -path x \\; -path y", [2]],
    ["find . -path '*a*' -okdir print -path", [2]],
    ["find $X -path '*a*'", []],
    ['find . -path $X -path y', [2]],
  ])('reads only the sure primaries of: %s', (line, expected) => {
    expect(findPathPrimaries(parseShell(line)[0]?.marked ?? [], 1)).toEqual(expected)
  })
})
