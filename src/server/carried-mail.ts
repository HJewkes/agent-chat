import fs from 'node:fs'
import path from 'node:path'
import type { DeliveredMessage, Provenance } from '../protocol.js'
import type { SpoolRecord } from './inbox-spool.js'

/**
 * CC-1765: mail a session received under a name it no longer holds. The broker keys an inbox on the
 * current name, so once a Codex thread reclaims its old one the spool holds the only copy the session
 * can still read. The records stay in the spool, marked, until `chat_inbox` returns them.
 */

export interface SpoolFile {
  file: string
  record: SpoolRecord
}

function readRecord(file: string): SpoolFile[] {
  try {
    return [{ file, record: JSON.parse(fs.readFileSync(file, 'utf8')) as SpoolRecord }]
  } catch {
    return []
  }
}

/** Oldest first, since a record's file name leads with its arrival time. */
export function spoolFiles(dir: string): SpoolFile[] {
  try {
    return fs
      .readdirSync(dir)
      .filter(name => name.endsWith('.json') && !name.startsWith('.'))
      .sort()
      .flatMap(name => readRecord(path.join(dir, name)))
  } catch {
    return []
  }
}

/** Rewritten through a dot-prefixed temp file, so a hook reading the spool never sees half a record. */
function markCarried({ file, record }: SpoolFile): void {
  const temp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.tmp`)
  try {
    fs.writeFileSync(temp, JSON.stringify({ ...record, carried: true }), { mode: 0o600 })
    fs.renameSync(temp, file)
  } catch {
    // Unmarked, the hook still announces it; a full disk must not cost the session its name.
  }
}

/** Mark every message waiting now as received under the name this session is giving up. */
export function carrySpooledMail(dir: string): void {
  for (const entry of spoolFiles(dir)) if (entry.record.kind === 'message') markCarried(entry)
}

const asDelivered = ({ msgId, meta, text, at }: SpoolRecord): DeliveredMessage => ({
  msgId: msgId ?? '',
  from: meta.from ?? 'agent-chat',
  text,
  at: at ?? 0,
  ...(meta.in_reply_to === undefined ? {} : { inReplyTo: meta.in_reply_to }),
  ...(meta.broadcast === 'true' ? { broadcast: true } : {}),
  ...(meta.audience === undefined ? {} : { audience: meta.audience.split(',') }),
  ...(meta.provenance === undefined ? {} : { provenance: meta.provenance as Provenance }),
})

export interface CarriedMail {
  messages: DeliveredMessage[]
  /** How many more wait for the next call. */
  left: number
}

/** Take up to `limit` carried messages, oldest first, out of the spool. */
export function takeCarriedMail(dir: string, limit: number): CarriedMail {
  const carried = spoolFiles(dir).filter(({ record }) => record.carried === true)
  const taken = carried.slice(0, limit)
  for (const { file } of taken) fs.rmSync(file, { force: true })
  return { messages: taken.map(({ record }) => asDelivered(record)), left: carried.length - taken.length }
}
