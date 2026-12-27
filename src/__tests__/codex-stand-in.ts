import fs from 'node:fs'
import path from 'node:path'

/** A `codex` for PATH that records each `codex queue` it is given and ends the way `mode` says. */

export type StandInMode = 'accept' | 'refuse' | 'hang' | 'accept-then-hang'

export interface QueueCall {
  argv: string[]
  thread: string
  message: string
  home: string | null
}

const SCRIPT = `#!${process.execPath}
const fs = require('node:fs')
const path = require('node:path')
const at = name => path.join(__dirname, name)
const argv = process.argv.slice(2)
const mode = fs.readFileSync(at('mode'), 'utf8')
const value = flag => argv[argv.indexOf(flag) + 1]
const call = { argv, thread: value('--thread'), message: value('--message'), home: process.env.CODEX_HOME ?? null }
if (mode.startsWith('accept')) fs.appendFileSync(at('calls'), JSON.stringify(call) + '\\n')
else fs.appendFileSync(at('refused'), JSON.stringify(call) + '\\n')
if (mode.startsWith('accept')) console.log('Queued message m for thread ' + call.thread + '.')
if (mode === 'refuse') {
  console.error('Error: no rollout found for thread id ' + call.thread)
  process.exit(1)
}
if (mode.endsWith('hang')) setInterval(() => {}, 1000)
`

const callsIn = (file: string): QueueCall[] =>
  fs.existsSync(file)
    ? fs
        .readFileSync(file, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map(line => JSON.parse(line) as QueueCall)
    : []

export function codexStandIn(root: string) {
  const dir = path.join(root, 'codex-bin')
  fs.mkdirSync(dir, { recursive: true })
  // CommonJS whatever package the temp dir sits in.
  fs.writeFileSync(path.join(dir, 'package.json'), '{"type":"commonjs"}')
  fs.writeFileSync(path.join(dir, 'codex'), SCRIPT, { mode: 0o755 })
  const [accepted, refused] = [path.join(dir, 'calls'), path.join(dir, 'refused')]
  return {
    path: `${dir}:${process.env.PATH ?? ''}`,
    mode: (mode: StandInMode): void => fs.writeFileSync(path.join(dir, 'mode'), mode),
    /** What Codex took: each is one turn in the thread. */
    calls: (): QueueCall[] => callsIn(accepted),
    refused: (): QueueCall[] => callsIn(refused),
    clear: (): void => {
      for (const file of [accepted, refused]) fs.rmSync(file, { force: true })
    },
  }
}
