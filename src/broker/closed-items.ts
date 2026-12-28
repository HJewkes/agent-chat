/** Close rows the human undid. A `reopened` row's `ref` is the CLOSE's msg_id; the item is in its `meta.item`. */
export const UNDONE_CLOSES = `SELECT ref FROM events WHERE kind = 'reopened' AND ref IS NOT NULL`

/** An item is closed once something references it as answered or dismissed, and that close was not undone. */
export const CLOSED = `SELECT ref FROM events WHERE kind IN ('answer','resolution') AND ref IS NOT NULL
  AND COALESCE(msg_id, '') NOT IN (${UNDONE_CLOSES})`
