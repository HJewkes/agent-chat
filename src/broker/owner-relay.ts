/** CC-1778: how a relay of an answer the owner already gave opens. */
const OWNER_RELAY = /^\s*owner decision on question\b/i

/**
 * Whether `text` only reports an owner decision. Such a row is filed as a notice with no item kind: readers
 * of the queue count `needs-grant` and `ready-to-merge` rows as approvals still waiting on the owner.
 */
export const isOwnerRelay = (text: unknown): boolean => typeof text === 'string' && OWNER_RELAY.test(text)
