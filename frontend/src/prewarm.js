import { whenIdle } from './afterPaint'
import { loadWatchlist } from './watchlist'

export const STARTER_SYMBOLS = ['AAPL', 'MSFT', 'NVDA', 'SPY']

const START_DELAY_MS = 3000
const GAP_MS = 1500 // keeps the provider far away from its rate limit
const MAX_REQUESTS = 30 // per idle period
const MAX_FAILURES = 2

const candidates = () => [...new Set(
  [...STARTER_SYMBOLS, ...loadWatchlist().map(item => String(item.symbol).toUpperCase())],
)].filter(name => /^[A-Z0-9.-]{1,20}$/.test(name))

/**
 * Cache starter and watchlist symbols one at a time while the app is idle.
 * Returns start(), which returns a stop function; stopping also aborts the
 * request in flight. Each start continues after the last symbol handled.
 */
export function createPrewarmer(prewarm) {
  let last = null

  const run = async signal => {
    const pause = ms => new Promise(resolve => {
      const timer = setTimeout(resolve, ms)
      signal.addEventListener('abort', () => { clearTimeout(timer); resolve() }, { once: true })
    })
    await pause(START_DELAY_MS)
    const symbols = candidates()
    const next = symbols.indexOf(last) + 1
    let requests = 0
    let failures = 0
    for (const symbol of [...symbols.slice(next), ...symbols.slice(0, next)]) {
      if (requests >= MAX_REQUESTS || failures >= MAX_FAILURES) return
      await new Promise(resolve => {
        const cancel = whenIdle(resolve)
        signal.addEventListener('abort', () => { cancel(); resolve() }, { once: true })
      })
      if (signal.aborted) return
      try {
        const requested = await prewarm(symbol, signal)
        if (signal.aborted) return
        last = symbol
        if (requested) {
          requests += 1
          await pause(GAP_MS)
        }
      } catch {
        if (signal.aborted) return
        // One bad ticker is fine; repeated failures mean the provider is not.
        last = symbol
        requests += 1
        failures += 1
      }
    }
  }

  return () => {
    const controller = new AbortController()
    void run(controller.signal)
    return () => controller.abort()
  }
}
