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

export function detectPricePatterns(data, options) {
  return dedupeOverlappingPatterns(
    PRICE_PATTERN_DETECTORS
      .flatMap(detect => detect(data, options))
      .filter(p => !(isContinuation(p) && p.status === 'failed')),
  )
}
