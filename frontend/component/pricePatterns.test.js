import { describe, expect, it, vi } from 'vitest'
import {
  detectDoubleBottoms,
  detectDoubleTops,
  detectHeadShoulders,
  detectInverseHeadShoulders,
  detectPricePatterns,
  dedupeOverlappingPatterns,
  detectBullFlags,
  detectBearFlags,
} from './pricePatterns'
import { createPricePatternPrimitive } from './pricePatternChart'

const candle = (time, high, low, close = high - 1) => ({
  time,
  open: close,
  high,
  low,
  close,
  volume: 100,
})

const options = {
  leftBars: 1,
  rightBars: 1,
  minBarsBetweenBottoms: 4,
  maxBarsBetweenBottoms: 8,
}

const downtrend = [
  candle(0, 110, 100),
  candle(1, 135, 125),
  candle(2, 112, 108),
  candle(3, 125, 118),
  candle(4, 112, 104),
  candle(5, 108, 100),
  candle(6, 112, 104),
  candle(7, 120, 110),
  candle(8, 114, 106),
  candle(9, 111, 103),
  candle(10, 108, 101),
  candle(11, 114, 105),
  candle(12, 121, 111, 121),
  candle(13, 119, 112),
]

const mirror = data => data.map(bar => ({
  ...bar,
  open: 10000 / bar.open,
  high: 10000 / bar.low,
  low: 10000 / bar.high,
  close: 10000 / bar.close,
}))

const hsOptions = {
  leftBars: 1,
  rightBars: 1,
  minBarsLeg: 3,
  maxBarsLeg: 20,
  minHeadClearance: 0.03,
  shoulderTolerance: 0.05,
}

/** Classic H&S: LS@1 → N1@3 → Head@5 → N2@7 → RS@9, breakout@12 */
const headShoulders = [
  candle(0, 100, 90, 95),
  candle(1, 120, 105, 115),
  candle(2, 110, 100, 105),
  candle(3, 105, 85, 90),
  candle(4, 115, 95, 110),
  candle(5, 145, 125, 140),
  candle(6, 130, 110, 120),
  candle(7, 115, 88, 95),
  candle(8, 118, 100, 112),
  candle(9, 122, 108, 118),
  candle(10, 112, 100, 105),
  candle(11, 108, 95, 100),
  candle(12, 100, 80, 82),
]

describe('double bottom', () => {
  it('requires a downtrend before the first bottom', () => {
    const uptrend = downtrend.map((bar, index) => {
      if (index === 1) return { ...bar, high: 115 }
      if (index === 2) return { ...bar, low: 90 }
      return bar
    })

    expect(detectDoubleBottoms(uptrend, options)).toEqual([])
    expect(detectDoubleBottoms(downtrend, options)).toMatchObject([
      { nameKey: 'patternDoubleBottom' },
    ])
  })

  it('keeps a failed pattern with its invalidating candle', () => {
    const failed = downtrend.map(bar => bar.time === 12
      ? candle(12, 105, 95, 99)
      : bar)
    const [pattern] = detectDoubleBottoms(failed, options)

    expect(pattern.status).toBe('failed')
    expect(pattern.invalidated.time).toBe(12)
  })
})

describe('double top', () => {
  const topOptions = {
    leftBars: 1,
    rightBars: 1,
    minBarsBetweenTops: 4,
    maxBarsBetweenTops: 8,
  }

  it('mirrors the double-bottom rules and confirms below the neckline', () => {
    const [pattern] = detectDoubleTops(mirror(downtrend), topOptions)

    expect(pattern.type).toBe('double-top')
    expect(pattern.status).toBe('confirmed')
    expect(pattern.breakout.time).toBe(12)
    expect(pattern.lines).toHaveLength(2)
    expect(pattern.nameKey).toBe('patternDoubleTop')
  })

  it('keeps a failed pattern with its invalidating candle', () => {
    const failedBottom = downtrend.map(bar => bar.time === 12
      ? candle(12, 105, 95, 99)
      : bar)
    const [pattern] = detectDoubleTops(mirror(failedBottom), topOptions)

    expect(pattern.status).toBe('failed')
    expect(pattern.invalidated.time).toBe(12)
  })
})

describe('head and shoulders', () => {
  it('confirms classic pattern on sloping neckline break', () => {
    const [pattern] = detectHeadShoulders(headShoulders, hsOptions)

    expect(pattern).toMatchObject({
      type: 'head-shoulders',
      nameKey: 'patternHeadShoulders',
      status: 'confirmed',
      color: '#ef5350',
    })
    expect(pattern.breakout.time).toBe(12)
    expect(pattern.lines).toHaveLength(2)
    expect(pattern.lines[0].points).toHaveLength(5)
  })

  it('fails when close breaks above the head before neckline', () => {
    const failed = headShoulders.map(bar => bar.time === 12
      ? candle(12, 150, 140, 148)
      : bar)
    const [pattern] = detectHeadShoulders(failed, hsOptions)

    expect(pattern.status).toBe('failed')
    expect(pattern.invalidated.time).toBe(12)
  })

  it('stays pending when neither breakout nor head fail occurs', () => {
    const pending = headShoulders.slice(0, 12)
    const [pattern] = detectHeadShoulders(pending, hsOptions)

    expect(pattern.status).toBe('pending')
    expect(pattern.breakout).toBeUndefined()
    expect(pattern.invalidated).toBeUndefined()
  })

  it('rejects when neckline troughs differ by more than 5%', () => {
    const skewed = headShoulders.map(bar => bar.time === 7
      ? candle(7, 115, 70, 80)
      : bar)
    expect(detectHeadShoulders(skewed, hsOptions)).toEqual([])
  })

  it('rejects when right leg is much longer than left leg', () => {
    // Compact left (LS@1→Head@5), stretched right to RS@17 — ratio 3 > 2.
    // Mid highs stay below shoulderTolerance of LS so no early RS sneak-in.
    const stretched = [
      candle(0, 100, 90, 95),
      candle(1, 120, 105, 115),
      candle(2, 110, 100, 105),
      candle(3, 105, 85, 90),
      candle(4, 115, 95, 110),
      candle(5, 145, 125, 140),
      candle(6, 130, 110, 120),
      candle(7, 115, 88, 95),
      candle(8, 108, 100, 104),
      candle(9, 110, 98, 102),
      candle(10, 109, 99, 103),
      candle(11, 111, 97, 101),
      candle(12, 110, 98, 102),
      candle(13, 112, 100, 104),
      candle(14, 111, 99, 103),
      candle(15, 113, 101, 106),
      candle(16, 112, 100, 105),
      candle(17, 122, 108, 118),
      candle(18, 112, 100, 105),
      candle(19, 100, 80, 82),
    ]
    expect(detectHeadShoulders(stretched, { ...hsOptions, maxBarsLeg: 20, maxLegAsymmetry: 2 })).toEqual([])
  })

  it('does not use a far left peak that skips an intervening shoulder', () => {
    // Far peak@1, real shoulder@5, N1@7, Head@9, N2@11, RS@13
    const skipped = [
      candle(0, 100, 90, 95),
      candle(1, 122, 105, 115),
      candle(2, 115, 100, 108),
      candle(3, 112, 98, 105),
      candle(4, 114, 100, 108),
      candle(5, 118, 105, 112),
      candle(6, 110, 95, 100),
      candle(7, 105, 85, 90),
      candle(8, 120, 100, 115),
      candle(9, 145, 125, 140),
      candle(10, 125, 105, 115),
      candle(11, 112, 88, 95),
      candle(12, 115, 100, 110),
      candle(13, 121, 108, 118),
      candle(14, 110, 100, 105),
      candle(15, 100, 80, 82),
    ]
    const patterns = detectHeadShoulders(skipped, hsOptions)
    expect(patterns.length).toBeGreaterThan(0)
    // LS must be adjacent shoulder@5 — never far peak@1 that skips it
    expect(patterns.every(p => p.lines[0].points[0].index === 5)).toBe(true)
  })

  it('mirrors rules for inverse head and shoulders', () => {
    const [pattern] = detectInverseHeadShoulders(mirror(headShoulders), hsOptions)

    expect(pattern.type).toBe('inverse-head-shoulders')
    expect(pattern.nameKey).toBe('patternInverseHeadShoulders')
    expect(pattern.status).toBe('confirmed')
    expect(pattern.breakout.time).toBe(12)
    expect(pattern.color).toBe('#26a69a')
  })
})

describe('price patterns', () => {
  it('keeps failed patterns as dotted overlays in the chart feed', () => {
    const failed = downtrend.map(bar => bar.time === 12
      ? candle(12, 105, 95, 99)
      : bar)

    expect(detectPricePatterns(failed, options)).toMatchObject([
      { type: 'double-bottom', status: 'failed' },
    ])
  })

  it('includes head and shoulders in the combined detector feed', () => {
    const patterns = detectPricePatterns(headShoulders, hsOptions)
    expect(patterns.some(p => p.type === 'head-shoulders' && p.status === 'confirmed')).toBe(true)
  })

  it('keeps one winner when any pattern types overlap in time', () => {
    const line = (start, end) => [{
      style: 'status',
      points: [{ index: start, time: start, price: 1 }, { index: end, time: end, price: 1 }],
    }]
    const kept = dedupeOverlappingPatterns([
      { type: 'head-shoulders', status: 'pending', startIndex: 0, lines: line(0, 10) },
      { type: 'inverse-head-shoulders', status: 'confirmed', startIndex: 5, lines: line(5, 15) },
      { type: 'double-bottom', status: 'confirmed', startIndex: 20, lines: line(20, 30) },
    ])

    expect(kept).toMatchObject([
      { type: 'inverse-head-shoulders', status: 'confirmed' },
      { type: 'double-bottom', status: 'confirmed' },
    ])
  })

  it('renders normalized geometry without knowing the pattern type', () => {
    const ctx = {
      beginPath: vi.fn(),
      stroke: vi.fn(),
      moveTo: vi.fn(),
      lineTo: vi.fn(),
      setLineDash: vi.fn(),
      measureText: vi.fn(() => ({ width: 20 })),
      arcTo: vi.fn(),
      closePath: vi.fn(),
      fill: vi.fn(),
      fillRect: vi.fn(),
      fillText: vi.fn(),
      restore: vi.fn(),
      save: vi.fn(),
    }
    const strokeColors = []
    Object.defineProperty(ctx, 'strokeStyle', { set: color => { strokeColors.push(color) } })
    const primitive = createPricePatternPrimitive()
    primitive.attached({
      chart: { timeScale: () => ({ timeToCoordinate: time => time }) },
      series: { priceToCoordinate: price => price },
      requestUpdate: vi.fn(),
    })
    primitive.setLabelResolver(key => `translated:${key}`)
    const pattern = {
      nameKey: 'patternName',
      status: 'confirmed',
      color: '#fff',
      lines: [{
        points: [{ time: 1, price: 10 }, { time: 2, price: 20 }],
        style: 'status',
      }],
    }
    primitive.setPatterns([
      { ...pattern, type: 'double-top', direction: 'bearish', status: 'failed', color: '#ef5350', pendingColor: '#bad' },
      { ...pattern, type: 'double-bottom', direction: 'bullish', status: 'pending', color: '#26a69a', pendingColor: '#bad' },
    ])

    primitive.paneViews()[0].renderer().draw({
      useBitmapCoordinateSpace: draw => draw({
        context: ctx,
        horizontalPixelRatio: 1,
        verticalPixelRatio: 1,
      }),
    })

    expect(ctx.moveTo).toHaveBeenCalledWith(1, 10)
    expect(ctx.lineTo).toHaveBeenCalledWith(2, 20)
    expect(ctx.fillRect).toHaveBeenCalledWith(1, 10, 1, 10)
    expect(ctx.fillText).toHaveBeenCalledWith('translated:patternName', 1.5, -4)
    expect(ctx.fillText).toHaveBeenCalledWith('translated:patternName', 1.5, 34)
    expect(new Set(strokeColors)).toEqual(new Set(['#ef5350', '#26a69a']))
  })
})

/**
 * Bull flag: base@0-2 (low 99), pole 2→7 (high 120, +21% in 5 bars),
 * flag 8-13 drifting down 1/bar in a 3-wide channel, breakout close@14.
 */
const bullFlag = [
  candle(0, 101, 99, 100),
  candle(1, 101, 99, 100),
  candle(2, 101, 99, 100),
  candle(3, 104, 100, 103),
  candle(4, 108, 103, 107),
  candle(5, 113, 107, 112),
  candle(6, 117, 111, 116),
  candle(7, 120, 115, 119),
  candle(8, 119, 116, 117.5),
  candle(9, 118, 115, 116.5),
  candle(10, 117, 114, 115.5),
  candle(11, 116, 113, 114.5),
  candle(12, 115, 112, 113.5),
  candle(13, 114, 111, 112.5),
  candle(14, 118, 113, 117),
]

describe('flags', () => {
  it('confirms a bull flag on the first close above the upper channel line', () => {
    const [pattern, ...rest] = detectBullFlags(bullFlag)

    expect(rest).toEqual([])
    expect(pattern).toMatchObject({
      type: 'bull-flag',
      nameKey: 'patternBullFlag',
      direction: 'bullish',
      status: 'confirmed',
      color: '#26a69a',
    })
    expect(pattern.breakout.time).toBe(14)
    expect(pattern.invalidated).toBeUndefined()
  })

  it('mirrors the bull rules for a bear flag that breaks down below the lower channel line', () => {
    const [pattern, ...rest] = detectBearFlags(mirror(bullFlag))

    expect(rest).toEqual([])
    expect(pattern).toMatchObject({
      type: 'bear-flag',
      nameKey: 'patternBearFlag',
      direction: 'bearish',
      status: 'confirmed',
      color: '#ef5350',
    })
    expect(pattern.breakout.time).toBe(14)
  })

  it('stays pending while price is still inside the channel', () => {
    const [pattern] = detectBullFlags(bullFlag.slice(0, 14))

    expect(pattern.status).toBe('pending')
    expect(pattern.breakout).toBeUndefined()
    expect(pattern.invalidated).toBeUndefined()
  })

  it('fails on a close below the flag low and is hidden from the chart feed', () => {
    const brokeDown = bullFlag.map(bar => bar.time === 14 ? candle(14, 112, 108, 109) : bar)
    const [pattern] = detectBullFlags(brokeDown)

    expect(pattern.status).toBe('failed')
    expect(pattern.invalidated.time).toBe(14)
    expect(detectPricePatterns(brokeDown).filter(p => p.type === 'bull-flag')).toEqual([])
  })

  it('can require above-average volume on the breakout candle', () => {
    const volumeOptions = { requireBreakoutVolume: true, avgVolumePeriod: 5 }
    const loud = bullFlag.map(bar => bar.time === 14 ? { ...bar, volume: 200 } : bar)

    expect(detectBullFlags(bullFlag, volumeOptions)).toMatchObject([{ status: 'pending' }])
    expect(detectBullFlags(loud, volumeOptions)).toMatchObject([{ status: 'confirmed' }])
  })

  it('judges the whole pause, so a narrowing pause is no flag even if it starts parallel', () => {
    const pennant = [
      ...bullFlag.slice(0, 8),
      ...[0, 1, 2, 3, 4, 5, 6].map(k => candle(8 + k, 119 - 0.5 * k, 111 + 0.5 * k, 115)),
      candle(15, 120, 116, 119),
    ]
    expect(detectBullFlags(pennant)).toEqual([])
  })

  it('judges the whole pause, so a late dip past half the pole is no flag', () => {
    const deepLate = [
      ...bullFlag.slice(0, 8),
      ...[8, 9, 10, 11, 12].map(t => candle(t, 117, 114, 115.5)),
      candle(13, 117, 109, 115),
      candle(14, 117, 109, 115),
      candle(15, 119, 115, 118.5),
    ]
    expect(detectBullFlags(deepLate)).toEqual([])
  })

  it('rejects a channel drifting with the pole by more than the flat tolerance', () => {
    const rising = [
      ...bullFlag.slice(0, 8),
      ...[0, 1, 2, 3, 4].map(k => candle(8 + k, 117 + 0.25 * k, 114 + 0.25 * k, 115.5 + 0.25 * k)),
      candle(13, 119.5, 116, 119),
    ]
    expect(detectBullFlags(rising)).toEqual([])
  })

  it('finds the flagpole start after an earlier, higher peak', () => {
    const shifted = bullFlag.map(bar => ({ ...bar, time: bar.time + 3 }))
    const afterPeak = [
      candle(0, 104, 98, 100),
      candle(1, 125, 102, 110),
      candle(2, 115, 103, 104),
      ...shifted,
    ]
    expect(detectBullFlags(afterPeak)).toMatchObject([
      { type: 'bull-flag', status: 'confirmed', breakout: { time: 17 } },
    ])
  })

  it('rejects a flagpole that is not near-straight', () => {
    const closes = [100, 118, 101, 117, 102, 120, 118, 117, 116, 115, 114, 119]
    const choppy = closes.map((close, t) => candle(t, close + 1, close - 1, close))
    expect(detectBullFlags(choppy)).toEqual([])
  })

  it('includes confirmed flags in the chart feed', () => {
    expect(detectPricePatterns(bullFlag)).toMatchObject([
      { type: 'bull-flag', status: 'confirmed' },
    ])
  })

  // Pole of 5 bars (lows 99 then 100) allows a 7-bar flag (8-14), or 6 bars from the shallower start.
  const flatFlag = [
    ...bullFlag.slice(0, 8),
    ...[8, 9, 10, 11, 12, 13, 14].map(t => t % 2 === 0
      ? candle(t, 119, 116, 117.5)
      : candle(t, 118.6, 115.6, 117)),
  ]
  const inside = t => candle(t, 118.5, 116.5, 117.5)

  it('fails a flag whose close beyond the channel lacks volume and no breakout follows within 10 bars', () => {
    // Bar 15 closes above the channel on ordinary volume; last breakout chance is bar 24.
    const quiet = [
      ...flatFlag,
      candle(15, 119.8, 118, 119.5),
      ...Array.from({ length: 11 }, (_, k) => inside(16 + k)),
    ]
    const volumeOptions = { requireBreakoutVolume: true, avgVolumePeriod: 5 }

    expect(detectBullFlags(quiet.slice(0, 24), volumeOptions)).toMatchObject([{ status: 'pending' }])
    const [pattern] = detectBullFlags(quiet, volumeOptions)
    expect(pattern.status).toBe('failed')
    expect(pattern.invalidated.time).toBe(24)
    expect(detectPricePatterns(quiet, volumeOptions).filter(p => p.type === 'bull-flag')).toEqual([])
  })

  it('rejects a pause that outlasts the maximum flag length', () => {
    const dragging = [...flatFlag, ...Array.from({ length: 12 }, (_, k) => inside(15 + k))]
    expect(detectBullFlags(dragging)).toEqual([])
  })

  it('does not truncate the pause to fit a shallower flagpole start (deep late wick)', () => {
    const deepWick = [
      ...bullFlag.slice(0, 8),
      ...[8, 9, 10, 11, 12, 13].map(t => candle(t, 117, 114, 115.5)),
      candle(14, 117, 109, 115),
      candle(15, 119, 115, 118),
    ]
    expect(detectBullFlags(deepWick)).toEqual([])
  })

  it('does not truncate the pause to fit a shallower flagpole start (pennant)', () => {
    const pennant = [
      ...bullFlag.slice(0, 8),
      ...[0, 1, 2, 3, 4, 5, 6].map(k => candle(8 + k, 119 - 0.375 * k, 111 + 0.375 * k, 115)),
      candle(15, 120, 116, 119),
    ]
    expect(detectBullFlags(pennant)).toEqual([])
  })

  it('treats a close below the flag low as a failure even above the projected upper line', () => {
    const steep = [
      ...bullFlag.slice(0, 8),
      ...[0, 1, 2, 3, 4].map(k => candle(8 + k, 119 - k, 118.5 - k, 118.75 - k)),
      candle(13, 114.6, 114, 114.25),
    ]
    const [pattern] = detectBullFlags(steep)
    expect(pattern.status).toBe('failed')
    expect(pattern.invalidated.time).toBe(13)
  })

  it('rejects a pole that moves less than 8%', () => {
    // Squash prices toward 100: same shape and retracement, pole only ~6%.
    const squash = bar => ({
      ...bar,
      open: 100 + (bar.open - 100) * 0.3,
      high: 100 + (bar.high - 100) * 0.3,
      low: 100 + (bar.low - 100) * 0.3,
      close: 100 + (bar.close - 100) * 0.3,
    })
    expect(detectBullFlags(bullFlag.map(squash))).toEqual([])
  })

  it('rejects a flag that retraces more than half the pole', () => {
    // Channel shifted 3 lower: flag low 108 gives back 12 of the 21-point pole.
    const deep = bullFlag.map(bar => bar.time >= 8 && bar.time <= 13
      ? candle(bar.time, bar.high - 3, bar.low - 3, bar.close - 3)
      : bar)
    expect(detectBullFlags(deep)).toEqual([])
  })

  it('rejects a bull flag that drifts upward with the pole', () => {
    const rising = bullFlag.map(bar => bar.time >= 8 && bar.time <= 13
      ? candle(bar.time, 106 + bar.time, 103 + bar.time, 104.5 + bar.time)
      : bar)
    expect(detectBullFlags(rising)).toEqual([])
  })

  it('rejects a converging (pennant) channel', () => {
    const pennant = bullFlag.map(bar => bar.time >= 8 && bar.time <= 13
      ? candle(bar.time, 127.5 - bar.time, 108.8 + 0.4 * bar.time, 118 - 0.3 * bar.time)
      : bar)
    expect(detectBullFlags(pennant)).toEqual([])
  })

  it('keeps flags alongside overlapping reversal patterns and one flag per overlap', () => {
    const line = (start, end, style = 'status') => ({
      style,
      points: [{ index: start, time: start, price: 1 }, { index: end, time: end, price: 1 }],
    })
    const kept = dedupeOverlappingPatterns([
      { type: 'double-bottom', status: 'confirmed', startIndex: 0, lines: [line(0, 10)] },
      { type: 'bull-flag', status: 'pending', startIndex: 8, lines: [line(8, 12, 'solid'), line(13, 18)] },
      { type: 'bull-flag', status: 'confirmed', startIndex: 9, lines: [line(9, 12, 'solid'), line(13, 20)] },
      { type: 'bear-flag', status: 'confirmed', startIndex: 15, lines: [line(15, 19, 'solid'), line(20, 26)] },
    ])

    expect(kept).toMatchObject([
      { type: 'double-bottom', status: 'confirmed' },
      { type: 'bull-flag', status: 'confirmed', startIndex: 9 },
    ])
  })

  it('shows a flag that grows out of a double bottom together with it', () => {
    // Double bottom (l1@5, l2@10, breakout@12) whose rally becomes the flagpole.
    const bottomThenFlag = [
      ...downtrend.slice(0, 13),
      candle(13, 126, 118, 125),
      candle(14, 130, 124, 129),
      candle(15, 129, 126, 127.5),
      candle(16, 128, 125, 126.5),
      candle(17, 127, 124, 125.5),
      candle(18, 126, 123, 124.5),
      candle(19, 125, 122, 123.5),
      candle(20, 124, 121, 122.5),
      candle(21, 129, 124, 128),
    ]

    expect(detectPricePatterns(bottomThenFlag, options)).toMatchObject([
      { type: 'double-bottom', status: 'confirmed' },
      { type: 'bull-flag', status: 'confirmed', breakout: { time: 21 } },
    ])
  })
})

describe('pattern direction', () => {
  it('marks every reversal pattern bullish or bearish', () => {
    const topOptions = { leftBars: 1, rightBars: 1, minBarsBetweenTops: 4, maxBarsBetweenTops: 8 }

    expect(detectDoubleBottoms(downtrend, options)[0].direction).toBe('bullish')
    expect(detectDoubleTops(mirror(downtrend), topOptions)[0].direction).toBe('bearish')
    expect(detectHeadShoulders(headShoulders, hsOptions)[0].direction).toBe('bearish')
    expect(detectInverseHeadShoulders(mirror(headShoulders), hsOptions)[0].direction).toBe('bullish')
  })
})

describe('price pattern overlay', () => {
  const mockContext = () => ({
    beginPath: vi.fn(),
    stroke: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    setLineDash: vi.fn(),
    measureText: vi.fn(() => ({ width: 20 })),
    arcTo: vi.fn(),
    closePath: vi.fn(),
    fill: vi.fn(),
    fillRect: vi.fn(),
    fillText: vi.fn(),
    restore: vi.fn(),
    save: vi.fn(),
  })

  const render = patterns => {
    const ctx = mockContext()
    const primitive = createPricePatternPrimitive()
    primitive.attached({
      chart: { timeScale: () => ({ timeToCoordinate: time => time }) },
      series: { priceToCoordinate: price => price },
      requestUpdate: vi.fn(),
    })
    primitive.setPatterns(patterns)
    primitive.paneViews()[0].renderer().draw({
      useBitmapCoordinateSpace: draw => draw({ context: ctx, horizontalPixelRatio: 1, verticalPixelRatio: 1 }),
    })
    return ctx
  }

  const flagLike = (type, direction) => ({
    type,
    direction,
    nameKey: type,
    status: 'pending',
    color: '#fff',
    lines: [
      { style: 'solid', points: [{ time: 0, price: 0 }, { time: 1, price: 12 }] },
      { style: 'status', points: [{ time: 1, price: 10 }, { time: 3, price: 8 }] },
      { style: 'status', points: [{ time: 1, price: 7 }, { time: 3, price: 5 }] },
    ],
  })

  it('places the label from the direction, not the type name', () => {
    // Box spans y 5..10; label text sits 14px beyond the chosen edge.
    const ctx = render([
      flagLike('double-top', 'bullish'),
      flagLike('inverse-head-shoulders', 'bearish'),
    ])

    expect(ctx.fillText).toHaveBeenCalledWith('double-top', 2, 24)
    expect(ctx.fillText).toHaveBeenCalledWith('inverse-head-shoulders', 2, -9)
  })

  it('shades the box over all channel lines but not the flagpole', () => {
    const ctx = render([flagLike('bull-flag', 'bullish')])

    expect(ctx.fillRect).toHaveBeenCalledTimes(1)
    expect(ctx.fillRect).toHaveBeenCalledWith(1, 5, 2, 5)
  })
})
