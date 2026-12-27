import { EventLog } from '../broker/event-log.js'
import type { AppendInput } from '../broker/event-store.js'
import type { ThreadDelivery } from './supervisor.js'

/** CC-1680: the receipt for one message handed to the thread, written straight into events.db like the inbox hook's. */
export function recordDelivered(
  log: { append(input: AppendInput): unknown },
  actor: string,
  delivery: ThreadDelivery,
): void {
  log.append({
    kind: 'delivered_to_thread',
    actor,
    ref: delivery.threadId,
    meta: {
      msgId: delivery.msgId,
      mode: delivery.mode,
      ...(delivery.latencyMs === undefined ? {} : { latencyMs: String(delivery.latencyMs) }),
    },
  })
}

export function writeDelivered(actor: string, delivery: ThreadDelivery): void {
  try {
    const log = new EventLog()
    try {
      recordDelivered(log, actor, delivery)
    } finally {
      log.close()
    }
  } catch {
    // A receipt must never cost the delivery it describes.
  }
}
