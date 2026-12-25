import { expect, it } from 'vitest'
import { detectSwingZones } from './swingZones'

const day = i => new Date(Date.UTC(2020, 0, 1) + i * 864e5).toISOString().slice(0, 10)
const candles = highs => highs.map((high, i) => ({ time: day(i), high, low: high - 2 }))

it('boxes a pivot high until price returns to within 1% of it', () => {
  const zones = detectSwingZones(candles([10, 11, 12, 20, 12, 11, 10, 13, 19.9, 15, 14, 13]))
  expect(zones).toMatchObject([{ time1: day(3), time2: day(8), price1: 8, price2: 20 }])
})

it('draws nothing for an open box or a short series', () => {
  expect(detectSwingZones(candles([10, 11, 12, 20, 12, 11, 10, 9]))).toEqual([])
  expect(detectSwingZones(candles([1, 2, 1]))).toEqual([])
})

// The original quadratic scan, kept here as an independent reference.
function referenceZones(data) {
  const zones = []
  let nextAllowed = 0
  for (let i = Math.max(3, data.length - 365); i < data.length - 3; i++) {
    const around = [-3, -2, -1, 1, 2, 3].map(offset => data[i + offset].high)
    if (i < nextAllowed || around.some(high => high >= data[i].high)) continue
    const end = data.findIndex((c, j) => j > i && c.high >= data[i].high * 0.99)
    if (end === -1) continue
    const lows = data.slice(i + 1, end).map(c => c.low)
    zones.push({ time1: data[i].time, time2: data[end].time, price1: Math.min(data[i].high, ...lows), price2: data[i].high })
    nextAllowed = end
  }
  return zones.slice(-10)
}

it('finds the same boxes as the original scan on varied price paths', () => {
  let seed = 7
  const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647
  let found = 0
  for (const [drift, length] of [[0, 900], [0.4, 900], [-0.4, 900], [0, 40], [-0.1, 366]]) {
    let price = 500
    const data = Array.from({ length }, (_, i) => {
      price = Math.max(20, price + (random() - 0.5) * 12 + drift)
      return { time: day(i), high: price + random() * 4, low: price - random() * 4 }
    })
    const expected = referenceZones(data)
    found += expected.length
    expect(detectSwingZones(data)).toEqual(expected)
  }
  expect(found).toBeGreaterThan(10)
})
