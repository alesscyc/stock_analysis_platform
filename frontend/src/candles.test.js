import { describe, expect, it } from 'vitest'
import { buildRows, fromRows, fromWire, joinHistory } from './candles'

const wire = (bars, extra = {}) => ({
  symbol: 'TEST', revision: 'r1', synced_at: 1786546800.5, complete: true, stale: false, warmup: 0,
  t: bars.map(b => b[0]), o: bars.map(b => b[1]), h: bars.map(b => b[2]),
  l: bars.map(b => b[3]), c: bars.map(b => b[4]), v: bars.map(b => b[5]), ...extra,
})

const weekdays = (count, start = '2020-01-06') => {
  const days = []
  for (let ms = Date.parse(start); days.length < count; ms += 864e5) {
    if (![0, 6].includes(new Date(ms).getUTCDay())) days.push(new Date(ms).toISOString().slice(0, 10))
  }
  return days
}
// Close runs 1, 2, 3, … so every average has a closed form.
const ramp = (count, extra) => wire(weekdays(count).map((t, i) => [t, i, i + 2, i - 1, i + 1, (i + 1) * 100]), extra)

describe('Local resampling', () => {
  const daily = fromWire(wire([
    ['2026-01-29', 10, 12, 9, 11, 100],
    ['2026-01-30', 11, 15, 10, 14, 200],
    ['2026-02-02', 14, 16, 13, 13, 300],
    ['2026-02-06', 13, 14, 5, 6, 400],
    ['2026-02-09', 6, 7, 4, 7, 500],
  ]))

  it('builds weekly candles labelled by their Monday', () => {
    expect(buildRows(daily, '1wk').rows).toMatchObject([
      { Date: '2026-01-26', Open: 10, High: 15, Low: 9, Close: 14, Volume: 300 },
      { Date: '2026-02-02', Open: 14, High: 16, Low: 5, Close: 6, Volume: 700 },
      { Date: '2026-02-09', Open: 6, High: 7, Low: 4, Close: 7, Volume: 500 },
    ])
  })

  it('builds monthly candles labelled by the first of the month', () => {
    expect(buildRows(daily, '1mo').rows).toMatchObject([
      { Date: '2026-01-01', Open: 10, High: 15, Low: 9, Close: 14, Volume: 300 },
      { Date: '2026-02-01', Open: 14, High: 16, Low: 4, Close: 7, Volume: 1200 },
    ])
  })

  it('keeps weeks together across a year end and before 1970', () => {
    const rows = dates => buildRows(fromWire(wire(dates.map(t => [t, 1, 1, 1, 1, 1]))), '1wk').rows.map(r => r.Date)
    expect(rows(['2025-12-31', '2026-01-02', '2026-01-05'])).toEqual(['2025-12-29', '2026-01-05'])
    expect(rows(['1962-01-02', '1962-01-05', '1962-01-08'])).toEqual(['1962-01-01', '1962-01-08'])
  })
})

describe('client-side moving averages', () => {
  it('matches closed-form averages and starts each one at its full window', () => {
    const { rows } = buildRows(fromWire(ramp(250)), '1d')
    for (const period of [10, 20, 50, 150, 200]) {
      expect(rows[period - 2][`${period}MA`]).toBeNull()
      expect(rows[period - 1][`${period}MA`]).toBe((period + 1) / 2)
      expect(rows[249][`${period}MA`]).toBe(250 - (period - 1) / 2)
    }
    expect(rows[18].vol20MA).toBeNull()
    expect(rows[249].vol20MA).toBe(24050)
  })

  it('averages resampled candles, not daily ones', () => {
    const { rows } = buildRows(fromWire(ramp(100)), '1wk')
    expect(rows).toHaveLength(20)
    expect(rows[8]['10MA']).toBeNull()
    expect(rows[9]['10MA']).toBe(27.5) // weekly closes 5, 10, … 50
  })

  it('uses warm-up candles for averages without showing them', () => {
    const { rows } = buildRows(fromWire(ramp(250, { warmup: 200, complete: false })), '1d')
    expect(rows).toHaveLength(50)
    expect(rows[0]).toMatchObject({ Close: 201, '200MA': 101.5 })
  })

  it('shows only whole resampled candles for a first-paint slice', () => {
    // Warm-up ends mid-week, so that week is completed by warm-up candles.
    const { rows } = buildRows(fromWire(ramp(20, { warmup: 12, complete: false })), '1wk')
    expect(rows).toHaveLength(2)
    expect(rows[0]).toMatchObject({ Date: '2020-01-20', Open: 10, Close: 15 })
  })
})

it('shows warm-up candles once nothing older can follow them', () => {
  const listed = fromWire(ramp(250, { warmup: 200, complete: true }))
  expect(buildRows(listed, '1d').rows).toHaveLength(250)
  expect(buildRows(listed, '1wk').rows).toHaveLength(50)
})

it('dates candles by when the server fetched them, not by when they arrived', () => {
  expect(fromWire(ramp(1)).syncedAt).toBe(1786546800500)
})

describe('row limit', () => {
  it('returns the most recent rows with the same values and says so', () => {
    const history = fromWire(ramp(400))
    const all = buildRows(history, '1d')
    const recent = buildRows(history, '1d', 60)
    expect(all.truncated).toBe(false)
    expect(recent.truncated).toBe(true)
    expect(recent.rows).toEqual(all.rows.slice(-60))
  })
})

describe('joining history', () => {
  const part = (dates, close, extra) => fromWire(wire(dates.map(t => [t, 1, 1, 1, close, 1]), extra))

  it('prepends a backfill and drops the warm-up marker once complete', () => {
    const recent = part(['2026-01-05', '2026-01-06'], 2, { warmup: 1, complete: false })
    const joined = joinHistory(part(['2020-01-01', '2026-01-05'], 1), recent)
    expect(joined).toMatchObject({ t: ['2020-01-01', '2026-01-05', '2026-01-06'], warmup: 0, complete: true })
    expect([...joined.c]).toEqual([1, 2, 2])
  })

  it('lets refreshed candles replace the overlap and keeps a partial history partial', () => {
    const partial = part(['2026-01-02', '2026-01-05', '2026-01-06'], 1, { warmup: 1, complete: false })
    const joined = joinHistory(partial, part(['2026-01-06', '2026-01-07'], 9, { complete: false }))
    expect(joined).toMatchObject({ t: ['2026-01-02', '2026-01-05', '2026-01-06', '2026-01-07'], warmup: 1, complete: false })
    expect([...joined.c]).toEqual([1, 1, 9, 9])
  })
})

describe('joining an incomplete refresh', () => {
  it('keeps cached sessions the refresh lacks', () => {
    const part = (dates, close) => fromWire(wire(dates.map(t => [t, 1, 1, 1, close, 1])))
    const joined = joinHistory(
      part(['2026-01-02', '2026-01-05', '2026-01-06', '2026-01-07', '2026-01-08'], 1),
      part(['2026-01-05', '2026-01-07', '2026-01-09'], 9),
    )
    expect(joined.t).toEqual(['2026-01-02', '2026-01-05', '2026-01-06', '2026-01-07', '2026-01-08', '2026-01-09'])
    expect([...joined.c]).toEqual([1, 9, 1, 9, 1, 9])
  })
})

it('adopts Screener rows as Full history', () => {
  const history = fromRows('MSFT', [
    { Date: '2026-01-02', Open: 1, High: 3, Low: 1, Close: 2, Volume: 5, '200MA': 1 },
    { prediction: {} },
  ], { revision: 'r7', syncedAt: 5 })
  expect(history).toMatchObject({ symbol: 'MSFT', revision: 'r7', syncedAt: 5, complete: true, t: ['2026-01-02'] })
  expect(buildRows(history, '1d').rows).toMatchObject([{ Date: '2026-01-02', Close: 2, Volume: 5 }])
})
