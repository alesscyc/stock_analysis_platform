/**
 * Bull Flag / Bear Flag detection: a sharp Flagpole followed by a short,
 * narrow, near-parallel channel drifting against (or sideways to) the pole.
 *
 * The bear detector is the vertical mirror of the bull detector: candles are
 * flipped into "up space" (price → -price), detected with the bull rules,
 * and the geometry is flipped back.
 */

/**
 * @typedef {import('./doubleReversal').Candle} Candle
 * @typedef {import('./doubleReversal').PricePattern} PricePattern
 */

import { keepBestPerOverlap } from './patternOverlap'

/**
 * @typedef {Object} FlagOptions
 * @property {number} [minFlagpoleMove] Minimum Flagpole rise as a fraction of its start price.
 * @property {number} [maxFlagpoleBars] Maximum bars from Flagpole start to end.
 * @property {number} [maxFlagpoleRetracement] Deepest pullback allowed inside the Flagpole, as a fraction of its height (keeps it near-straight).
 * @property {number} [minFlagBars]
 * @property {number} [maxFlagBars]
 * @property {number} [maxFlagToPoleRatio] Flag may last at most this many times the pole's bars.
 * @property {number} [maxRetracement] Flag may give back at most this fraction of the pole.
 * @property {number} [parallelTolerance] Max change in channel width across the flag, as a fraction of its widest point.
 * @property {number} [flatSlopeTolerance] Max drift in the pole's direction across the flag, as a fraction of the channel's width (noise-level only).
 * @property {number} [breakoutWindow] Bars after the flag's maximum length allowed for a Breakout before the flag fails.
 * @property {boolean} [requireBreakoutVolume]
 * @property {number} [breakoutVolumeMultiplier]
 * @property {number} [avgVolumePeriod]
 */

export const DEFAULT_FLAG_OPTIONS = {
  minFlagpoleMove: 0.08,
  maxFlagpoleBars: 15,
  maxFlagpoleRetracement: 0.25,
  minFlagBars: 5,
  maxFlagBars: 20,
  maxFlagToPoleRatio: 1.5,
  maxRetracement: 0.5,
  parallelTolerance: 0.5,
  flatSlopeTolerance: 0.1,
  breakoutWindow: 10,
  requireBreakoutVolume: false,
  breakoutVolumeMultiplier: 1.2,
  avgVolumePeriod: 20,
}

const FLAG_KINDS = {
  bullish: { type: 'bull-flag', nameKey: 'patternBullFlag', color: '#26a69a', sign: 1 },
  bearish: { type: 'bear-flag', nameKey: 'patternBearFlag', color: '#ef5350', sign: -1 },
}

function toUpSpace(data, sign) {
  if (sign === 1) return data
  return data.map(c => ({ high: -c.low, low: -c.high, close: -c.close, volume: c.volume }))
}

/** Least-squares line through `values`, offset to touch the outermost bar. */
function fitBoundary(start, values, side) {
  const n = values.length
  const meanX = start + (n - 1) / 2
  const meanY = values.reduce((sum, v) => sum + v, 0) / n
  let num = 0
  let den = 0
  values.forEach((v, k) => {
    const dx = start + k - meanX
    num += dx * (v - meanY)
    den += dx * dx
  })
  const slope = den ? num / den : 0
  const residuals = values.map((v, k) => v - (meanY + slope * (start + k - meanX)))
  const offset = side === 'upper' ? Math.max(...residuals) : Math.min(...residuals)
  return { slope, at: x => meanY + offset + slope * (x - meanX) }
}

function fitChannel(up, start, end) {
  const bars = up.slice(start, end + 1)
  const highs = bars.map(c => c.high)
  const lows = bars.map(c => c.low)
  return {
    start,
    end,
    high: Math.max(...highs),
    low: Math.min(...lows),
    upper: fitBoundary(start, highs, 'upper'),
    lower: fitBoundary(start, lows, 'lower'),
  }
}

function isFlagShaped(channel, pole, opts) {
  const { start, end, upper, lower } = channel
  if (channel.high > pole.endPrice) return false
  if ((pole.endPrice - channel.low) / pole.height > opts.maxRetracement) return false

  const widthStart = upper.at(start) - lower.at(start)
  const widthEnd = upper.at(end) - lower.at(end)
  const widest = Math.max(widthStart, widthEnd)
  if (widest <= 0 || Math.abs(widthStart - widthEnd) / widest > opts.parallelTolerance) return false

  const drift = ((upper.slope + lower.slope) / 2) * (end - start) / widest
  return drift <= opts.flatSlopeTolerance
}

function avgVolumeBefore(up, index, period) {
  if (index < period) return null
  let sum = 0
  for (let i = index - period; i < index; i++) sum += up[i].volume ?? 0
  return sum / period
}

function hasBreakoutVolume(up, index, opts) {
  if (!opts.requireBreakoutVolume) return true
  const avgVol = avgVolumeBefore(up, index, opts.avgVolumePeriod)
  return avgVol !== null && (up[index].volume ?? 0) > avgVol * opts.breakoutVolumeMultiplier
}

function findOutcome(up, flag, deadline, opts) {
  for (let i = flag.end + 1; i < up.length && i <= deadline; i++) {
    const { close } = up[i]
    // Invalidation wins: a close below the flag low fails it even above a steeply falling upper line.
    if (close < flag.low) return { status: 'failed', index: i }
    if (close > flag.upper.at(i) && hasBreakoutVolume(up, i, opts)) return { status: 'confirmed', index: i }
  }
  if (up.length - 1 >= deadline) return { status: 'failed', index: deadline }
  return { status: 'pending' }
}

function isNearStraight(up, start, end, height, opts) {
  let runningHigh = up[start].high
  for (let i = start + 1; i <= end; i++) {
    if ((runningHigh - up[i].low) / height > opts.maxFlagpoleRetracement) return false
    runningHigh = Math.max(runningHigh, up[i].high)
  }
  return true
}

/**
 * Qualifying Flagpoles ending at `end`, deepest start first. A start is a bar
 * whose low is the lowest since the last high above the pole's end.
 */
function findFlagpoles(up, end, opts) {
  const endPrice = up[end].high
  const starts = []
  let lowest = Infinity
  for (let i = end - 1; i >= Math.max(0, end - opts.maxFlagpoleBars); i--) {
    if (up[i].high > endPrice) break
    if (up[i].low < lowest) {
      lowest = up[i].low
      starts.unshift(i)
    }
  }

  return starts
    .map(start => ({ start, end, startPrice: up[start].low, endPrice, height: endPrice - up[start].low }))
    .filter(pole => pole.height > 0
      && pole.height / Math.abs(pole.startPrice) >= opts.minFlagpoleMove
      && isNearStraight(up, pole.start, end, pole.height, opts))
}

/**
 * The whole pause after the Flagpole ending at `poleEnd`, independent of where
 * the pole starts: from the next bar until the bar before the first close
 * outside the channel so far, or to the last bar if the data ends first.
 * Null when it is shorter than minFlagBars or outlasts maxFlagBars.
 */
function findPause(up, poleEnd, opts) {
  const start = poleEnd + 1
  const lastAllowed = start + opts.maxFlagBars - 1
  for (let end = start + opts.minFlagBars - 1; end <= lastAllowed && end < up.length; end++) {
    const channel = fitChannel(up, start, end)
    const next = up[end + 1]
    if (!next || next.close > channel.upper.at(end + 1) || next.close < channel.low) return channel
  }
  return null
}

/** The flag for this pole, if the whole pause fits the pole's maximum flag length and is flag-shaped. */
function findFlag(up, pole, pause, opts) {
  const maxLength = Math.min(opts.maxFlagBars, Math.floor((pole.end - pole.start) * opts.maxFlagToPoleRatio))
  if (pause.end - pause.start + 1 > maxLength || !isFlagShaped(pause, pole, opts)) return null
  const deadline = pole.end + maxLength + opts.breakoutWindow
  return { pole, flag: pause, outcome: findOutcome(up, pause, deadline, opts) }
}

function toPricePattern({ pole, flag, outcome }, data, direction) {
  const kind = FLAG_KINDS[direction]
  const point = (index, upPrice) => ({ index, time: data[index].time, price: upPrice * kind.sign })
  const channelLine = line => ({
    points: [point(flag.start, line.at(flag.start)), point(flag.end, line.at(flag.end))],
    style: 'status',
    width: 2,
  })

  return {
    id: `${kind.type}-${pole.start}-${pole.end}-${flag.end}`,
    type: kind.type,
    nameKey: kind.nameKey,
    direction,
    status: outcome.status,
    startIndex: pole.start,
    color: kind.color,
    lines: [
      { points: [point(pole.start, pole.startPrice), point(pole.end, pole.endPrice)], style: 'solid', width: 2 },
      channelLine(flag.upper),
      channelLine(flag.lower),
    ],
    breakout: outcome.status === 'confirmed' ? data[outcome.index] : undefined,
    invalidated: outcome.status === 'failed' ? data[outcome.index] : undefined,
  }
}

function detectFlags(data, options, direction) {
  if (!data?.length) return []
  const opts = { ...DEFAULT_FLAG_OPTIONS, ...options }
  const up = toUpSpace(data, FLAG_KINDS[direction].sign)

  const flags = []
  for (let end = 1; end < up.length; end++) {
    const pause = findPause(up, end, opts)
    if (!pause) continue
    for (const pole of findFlagpoles(up, end, opts)) {
      const found = findFlag(up, pole, pause, opts)
      if (found) {
        flags.push(toPricePattern(found, data, direction))
        break
      }
    }
  }

  return keepBestPerOverlap(flags)
}

/**
 * @param {Candle[]} data Daily candles.
 * @param {FlagOptions} [options]
 * @returns {PricePattern[]} Bull flags, including failed ones.
 */
export function detectBullFlags(data, options = {}) {
  return detectFlags(data, options, 'bullish')
}

/**
 * Vertical mirror of detectBullFlags.
 * @param {Candle[]} data Daily candles.
 * @param {FlagOptions} [options]
 * @returns {PricePattern[]} Bear flags, including failed ones.
 */
export function detectBearFlags(data, options = {}) {
  return detectFlags(data, options, 'bearish')
}
