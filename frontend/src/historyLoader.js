import { fromRows, fromWire, joinHistory } from './candles'

const FRESH_MS = 5 * 60 * 1000
const OVERLAP_BARS = 5
const HISTORY_FLOOR = '1900-01-01'

export class NoDataError extends Error {}

const tomorrow = now => new Date(now + 24 * 60 * 60 * 1000).toISOString().slice(0, 10)

/**
 * Decides what a symbol's chart needs from the browser cache and the network.
 *
 * preload() readies recently used symbols after a reload.
 *
 * open(symbol, { signal, onUpdate }) runs a Chart load. onUpdate receives any of
 *   history   the candles to show from now on
 *   source    where the history came from: memory, indexeddb or network
 *   refresh   'error' when cached candles could not be brought up to date
 *   backfill  'loading' | 'idle' | 'error'
 * If the symbol is in memory the first update happens before open() returns.
 * When onUpdate returns a promise for the first candles, nothing else is
 * requested until it resolves. open() resolves once no request is pending and
 * rejects only when there is nothing to show.
 *
 * prewarm(symbol, signal) caches First paint data for an unknown symbol and
 * resolves to whether that took a request.
 *
 * adopt(symbol, rows, { revision, syncedAt }) caches Full history another
 * feature already downloaded.
 */
export function createHistoryLoader({ store, fetchJson, now = Date.now }) {
  const request = async (symbol, params, signal) => {
    const query = new URLSearchParams({ interval: '1d', chart_only: 'true', ...params })
    const payload = await fetchJson(`/api/stock/${symbol}?${query}`, signal)
    return { history: fromWire(payload), stale: payload.stale === true }
  }

  const isFresh = history => Math.abs(now() - history.syncedAt) < FRESH_MS

  const firstPaint = async (symbol, signal) => {
    const loaded = await request(symbol, { date_range: '2y' }, signal)
    if (!loaded.history.t.length) throw new NoDataError(symbol)
    return loaded
  }

  const fullHistory = async (symbol, signal) => (await request(symbol, { date_range: 'max' }, signal)).history

  const syncRecent = async (cached, signal) => {
    const { history: recent, stale } = await request(cached.symbol, {
      date_range: 'max',
      start_date: cached.t[Math.max(0, cached.t.length - OVERLAP_BARS)],
      end_date: tomorrow(now()),
    }, signal)
    if (stale || !recent.t.length) throw new Error('Recent candles are unavailable')
    if (recent.revision === cached.revision) return joinHistory(cached, recent)
    // Corporate-action invalidation: earlier prices changed as well.
    return cached.complete ? fullHistory(cached.symbol, signal) : (await firstPaint(cached.symbol, signal)).history
  }

  const backfill = async (partial, signal) => {
    const { history: older } = await request(partial.symbol, {
      date_range: 'max', start_date: HISTORY_FLOOR, end_date: partial.t[0],
    }, signal)
    if (older.revision !== partial.revision) return fullHistory(partial.symbol, signal)
    if (!older.complete) throw new Error('Older candles are unavailable')
    return joinHistory(older, partial)
  }

  return {
    preload: store.preload,

    async open(symbol, { signal, onUpdate }) {
      const emit = update => (signal.aborted ? undefined : onUpdate(update))
      let painted
      let history = store.peek(symbol)
      if (history) {
        painted = emit({ history, source: 'memory' })
        void store.get(symbol) // records the use
      } else {
        history = await store.get(symbol)
        if (history) painted = emit({ history, source: 'indexeddb' })
      }
      await painted
      if (signal.aborted) return

      if (!history || !isFresh(history)) {
        try {
          const loaded = history
            ? { history: await syncRecent(history, signal), stale: false }
            : await firstPaint(symbol, signal)
          if (signal.aborted) return
          history = loaded.history
          void store.put(history)
          painted = emit({ history, source: 'network', ...(loaded.stale && { refresh: 'error' }) })
        } catch (error) {
          if (signal.aborted) return
          if (!history) throw error
          emit({ refresh: 'error' })
        }
      }

      if (history.complete) return
      await painted
      if (signal.aborted) return
      emit({ backfill: 'loading' })
      try {
        history = await backfill(history, signal)
        if (signal.aborted) return
        void store.put(history)
        emit({ history, source: 'network', backfill: 'idle' })
      } catch {
        emit({ backfill: 'error' })
      }
    },

    async prewarm(symbol, signal) {
      if (await store.has(symbol) || signal.aborted) return false
      const { history } = await firstPaint(symbol, signal)
      if (!signal.aborted) void store.put(history, { opened: false })
      return true
    },

    adopt(symbol, rows, origin) {
      const history = fromRows(symbol, rows, origin)
      const known = store.peek(symbol)
      if (known?.complete && known.syncedAt >= history.syncedAt) return
      if (history.t.length) void store.put(history, { opened: false })
    },
  }
}
