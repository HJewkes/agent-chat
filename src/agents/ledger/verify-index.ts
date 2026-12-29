import { logEvent } from '../../broker/log.js'
import type { LedgerDb } from './db-shim.js'

/** The verifier's query must repeat this text exactly, or SQLite does not match it to the index. */
export const AGENT_ID_SQL = `json_extract(record, '$.agent.agentId')`

/**
 * CC-1782: every column the verifier reads of a finished execution, so its run every five minutes
 * reads this index and not the records, about 3 KB apiece. It leads with `phase` because the planner
 * otherwise keeps the package's own phase index, which reads every record.
 */
const VERIFY_INDEX = `CREATE INDEX IF NOT EXISTS agent_execution_verify
  ON agent_execution(phase, updated_at, ${AGENT_ID_SQL}, request_key, prepared_at)`

/** Only speed depends on the index, so failing to build it must not stop the ledger opening. */
export function ensureVerifyIndex(db: LedgerDb): void {
  try {
    db.exec(VERIFY_INDEX)
  } catch (err) {
    logEvent('ledger_index_error', { reason: String(err) })
  }
}
