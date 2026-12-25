import { afterPaint, whenIdle } from '../src/afterPaint'
import { detectDoubleBottoms, detectDoubleTops } from './doubleReversal'
import { detectHeadShoulders, detectInverseHeadShoulders } from './headShoulders'
import { detectBullFlags, detectBearFlags } from './flags'
import { keepBestPerOverlap } from './patternOverlap'

export { detectDoubleBottoms, detectDoubleTops } from './doubleReversal'
export { detectHeadShoulders, detectInverseHeadShoulders } from './headShoulders'
export { detectBullFlags, detectBearFlags } from './flags'

const PRICE_PATTERN_DETECTORS = [
  detectDoubleBottoms,
  detectDoubleTops,
  detectHeadShoulders,
  detectInverseHeadShoulders,
  detectBullFlags,
  detectBearFlags,
]

const CONTINUATION_TYPES = new Set(['bull-flag', 'bear-flag'])

const isContinuation = p => CONTINUATION_TYPES.has(p.type)

/**
 * One winner per overlapping time span, judged separately for Reversal
 * patterns (across their types) and Continuation patterns (flags), so a flag
 * can coexist with the reversal it grew out of.
 */
export function dedupeOverlappingPatterns(patterns) {
  return [
    ...keepBestPerOverlap(patterns.filter(p => !isContinuation(p))),
    ...keepBestPerOverlap(patterns.filter(isContinuation)),
  ].sort((a, b) => (a.startIndex ?? 0) - (b.startIndex ?? 0))
}

const finishPatterns = found => dedupeOverlappingPatterns(
  found.filter(p => !(isContinuation(p) && p.status === 'failed')),
)

export function detectPricePatterns(data, options) {
  return finishPatterns(PRICE_PATTERN_DETECTORS.flatMap(detect => detect(data, options)))
}

/**
 * detectPricePatterns for a chart that must stay responsive: starts after the
 * next paint and yields to the browser between detectors, since a scan over
 * decades of candles takes hundreds of milliseconds. `getData` is called when
 * the work starts. Returns a cancel function.
 */
export function detectPricePatternsWhenIdle(getData, onDone) {
  const found = []
  let data
  let cancel
  const runFrom = index => {
    cancel = whenIdle(() => {
      found.push(...PRICE_PATTERN_DETECTORS[index](data))
      if (index + 1 < PRICE_PATTERN_DETECTORS.length) runFrom(index + 1)
      else onDone(finishPatterns(found))
    })
  }
  cancel = afterPaint(() => {
    data = getData()
    runFrom(0)
  })
  return () => cancel()
}
