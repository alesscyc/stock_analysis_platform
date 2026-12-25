const PIVOT_WINDOW = 3 // bars on each side a pivot high must exceed
const LOOKBACK = 365
const MAX_ZONES = 10

/**
 * Boxes from a pivot high to the first later candle within 1% of it. Boxes do
 * not overlap, and one that price has not revisited yet is left out.
 *
 * Linear: pivots price never returns to are rejected by a suffix maximum, and
 * each accepted box is scanned once because the next pivot starts at its end.
 */
export function detectSwingZones(candles) {
  const first = Math.max(PIVOT_WINDOW, candles.length - LOOKBACK)
  const last = candles.length - PIVOT_WINDOW - 1
  if (last < first) return []

  const highestAfter = new Array(candles.length).fill(-Infinity)
  for (let i = candles.length - 2; i >= first; i--) {
    highestAfter[i] = Math.max(highestAfter[i + 1], candles[i + 1].high)
  }

  const isPivot = i => {
    for (let offset = 1; offset <= PIVOT_WINDOW; offset++) {
      if (candles[i - offset].high >= candles[i].high || candles[i + offset].high >= candles[i].high) return false
    }
    return true
  }

  const zones = []
  for (let i = first; i <= last;) {
    const top = candles[i].high
    if (!isPivot(i) || highestAfter[i] < top * 0.99) {
      i += 1
      continue
    }
    let end = i + 1
    let bottom = top
    while (candles[end].high < top * 0.99) {
      bottom = Math.min(bottom, candles[end].low)
      end += 1
    }
    zones.push({ time1: candles[i].time, time2: candles[end].time, price1: bottom, price2: top })
    i = end
  }
  return zones.slice(-MAX_ZONES)
}
