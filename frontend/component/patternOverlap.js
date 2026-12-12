/**
 * Shared ranking for overlapping Price Patterns: one winner per overlapping
 * time span, preferring confirmed, then pending, then failed, then the
 * shorter span.
 */

/** Bar-index span covered by every indexed point on any of the pattern's lines. */
function patternSpan(p) {
  const idxs = (p.lines ?? [])
    .flatMap(line => line.points.map(pt => pt.index))
    .filter(i => Number.isFinite(i))
  if (idxs.length) return { start: Math.min(...idxs), end: Math.max(...idxs) }
  return { start: p.startIndex ?? 0, end: p.startIndex ?? 0 }
}

function overlaps(a, b) {
  return a.start <= b.end && a.end >= b.start
}

function patternScore(p) {
  const statusRank = p.status === 'confirmed' ? 0 : p.status === 'pending' ? 1 : 2
  const { start, end } = patternSpan(p)
  return statusRank * 1e6 + (end - start)
}

/**
 * @template {import('./doubleReversal').PricePattern} T
 * @param {T[]} patterns
 * @returns {T[]} The best pattern of each overlapping group, ordered by startIndex.
 */
export function keepBestPerOverlap(patterns) {
  const ranked = [...patterns].sort((a, b) => {
    const diff = patternScore(a) - patternScore(b)
    return diff !== 0 ? diff : (a.startIndex ?? 0) - (b.startIndex ?? 0)
  })
  const kept = []
  for (const p of ranked) {
    const span = patternSpan(p)
    if (kept.some(k => overlaps(span, patternSpan(k)))) continue
    kept.push(p)
  }
  return kept.sort((a, b) => (a.startIndex ?? 0) - (b.startIndex ?? 0))
}
