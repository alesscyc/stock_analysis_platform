import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createPrewarmer } from './prewarm'

beforeEach(() => {
  vi.useFakeTimers()
  localStorage.setItem('stockai-watchlist', JSON.stringify(Array.from({ length: 50 }, (_, i) => ({ symbol: `W${i}` }))))
})
afterEach(() => { vi.useRealTimers(); localStorage.clear() })

const LONG = 120_000

it('continues where the previous idle period stopped, then starts over', async () => {
  const asked = []
  const prewarm = vi.fn(async symbol => { asked.push(symbol); return true })
  const start = createPrewarmer(prewarm)
  start()
  await vi.advanceTimersByTimeAsync(LONG)
  expect(asked).toHaveLength(30)
  expect(asked.slice(0, 5)).toEqual(['AAPL', 'MSFT', 'NVDA', 'SPY', 'W0'])
  start()
  await vi.advanceTimersByTimeAsync(LONG)
  expect(asked.slice(30, 54)).toEqual(Array.from({ length: 24 }, (_, i) => `W${i + 26}`))
  expect(asked.slice(54)).toEqual(['AAPL', 'MSFT', 'NVDA', 'SPY', 'W0', 'W1'])
})

it('does not spend its budget on symbols that are already cached', async () => {
  const asked = []
  createPrewarmer(async symbol => { asked.push(symbol); return Number(symbol.slice(1)) >= 40 })()
  await vi.advanceTimersByTimeAsync(LONG)
  expect(asked).toHaveLength(54)
})

it('repeats the symbol it was interrupted at', async () => {
  const asked = []
  const start = createPrewarmer((symbol, signal) => new Promise((resolve, reject) => {
    asked.push(symbol)
    signal.addEventListener('abort', () => reject(new Error('aborted')))
  }))
  const stop = start()
  await vi.advanceTimersByTimeAsync(5000)
  stop()
  start()
  await vi.advanceTimersByTimeAsync(5000)
  expect(asked).toEqual(['AAPL', 'AAPL'])
})
