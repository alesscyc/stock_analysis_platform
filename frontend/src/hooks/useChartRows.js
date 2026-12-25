import { useEffect, useMemo, useState } from 'react'
import { afterPaint } from '../afterPaint'
import { buildRows } from '../candles'

// Covers the initial viewport of every interval with room to pan.
const FIRST_PAINT_ROWS = 600

/**
 * Chart rows for a history and interval. A newly selected symbol or interval
 * gets its most recent rows first and all of them right after that paint, so
 * decades of candles never delay the first frame; `truncated` until then.
 * Rows once returned stay: the user may be looking at them when more arrive.
 */
export default function useChartRows(history, interval) {
  const context = history ? `${history.symbol} ${interval}` : null
  const [view, setView] = useState({ context, expanded: false, since: null })
  // Reset during render, so the first frame of a new context is never the full one.
  if (view.context !== context) setView({ context, expanded: false, since: null })
  const { expanded, since } = view.context === context ? view : { expanded: false, since: null }

  const { rows, truncated } = useMemo(
    () => (history ? buildRows(history, interval, expanded ? Infinity : FIRST_PAINT_ROWS, since) : { rows: [], truncated: false }),
    [history, interval, expanded, since],
  )
  const first = rows[0]?.Date
  if (view.context === context && !expanded && first && (!since || first < since)) setView({ ...view, since: first })

  useEffect(() => {
    if (!truncated) return
    return afterPaint(() => setView({ context, expanded: true, since: null }))
  }, [context, truncated])

  return { rows, truncated }
}
