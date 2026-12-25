import { IDBFactory } from 'fake-indexeddb'
import { expect, it, vi } from 'vitest'
import { createHistoryLoader } from './historyLoader'
import { createHistoryStore } from './historyStore'

const MINUTE = 60 * 1000
const rows = ['2026-08-10', '2026-08-11'].map(Date => ({ Date, Open: 1, High: 2, Low: 1, Close: 1.5, Volume: 10 }))

function setup() {
  let time = Date.parse('2026-08-12T15:00:00Z')
  const payload = () => ({
    symbol: 'KO', revision: 'r1', synced_at: time / 1000, complete: false, stale: false, warmup: 0,
    t: ['2026-08-11', '2026-08-12'], o: [1, 1], h: [2, 2], l: [1, 1], c: [1.5, 1.6], v: [10, 10],
  })
  const fetchJson = vi.fn(async () => payload())
  const now = () => time
  const store = createHistoryStore({ indexedDB: new IDBFactory(), now })
  const loader = createHistoryLoader({ store, fetchJson, now })
  return {
    store, loader, fetchJson, now, wait: ms => { time += ms },
    open: async symbol => {
      const updates = []
      await loader.open(symbol, { signal: new AbortController().signal, onUpdate: update => { updates.push(update) } })
      return updates
    },
  }
}

it('refreshes adopted Screener rows with one overlap request under their revision', async () => {
  const { loader, fetchJson, now, wait, open } = setup()
  loader.adopt('KO', rows, { revision: 'r1', syncedAt: now() - 4 * MINUTE })
  await open('KO')
  expect(fetchJson).not.toHaveBeenCalled()
  wait(2 * MINUTE) // six minutes after the server fetched them
  const updates = await open('KO')
  expect(fetchJson).toHaveBeenCalledTimes(1)
  expect(fetchJson.mock.calls[0][0]).toContain('start_date=2026-08-10')
  expect(updates.at(-1).history).toMatchObject({ revision: 'r1', complete: true, t: ['2026-08-10', '2026-08-11', '2026-08-12'] })
})

it('adopts newer rows over older ones, never the reverse', async () => {
  const { loader, store, now } = setup()
  loader.adopt('KO', rows, { revision: 'r2', syncedAt: now() })
  loader.adopt('KO', rows, { revision: 'r1', syncedAt: now() - MINUTE })
  expect(store.peek('KO').revision).toBe('r2')
  loader.adopt('KO', rows, { revision: 'r3', syncedAt: now() + MINUTE })
  expect(store.peek('KO').revision).toBe('r3')
})

it('requests nothing further until the first candles are painted', async () => {
  const { loader, fetchJson } = setup()
  let painted
  void loader.open('KO', {
    signal: new AbortController().signal,
    onUpdate: update => (update.history && !painted ? new Promise(resolve => { painted = resolve }) : undefined),
  })
  await vi.waitFor(() => expect(painted).toBeDefined())
  await new Promise(resolve => setTimeout(resolve, 20))
  expect(fetchJson).toHaveBeenCalledTimes(1)
  painted()
  await vi.waitFor(() => expect(fetchJson).toHaveBeenCalledTimes(2))
  expect(fetchJson.mock.calls[1][0]).toContain('start_date=1900-01-01')
})

it('requests nothing for a symbol another tab has just stored', async () => {
  const indexedDB = new IDBFactory()
  const now = () => Date.parse('2026-08-12T15:00:00Z')
  const fetchJson = vi.fn(async () => { throw new Error('offline') })
  const tab = () => createHistoryLoader({ store: createHistoryStore({ indexedDB, now }), fetchJson, now })
  const loader = tab()
  await loader.preload()
  tab().adopt('KO', rows, { revision: 'r1', syncedAt: now() })
  await new Promise(resolve => setTimeout(resolve, 20))
  const sources = []
  await loader.open('KO', { signal: new AbortController().signal, onUpdate: ({ source }) => { sources.push(source) } })
  expect(sources).toEqual(['indexeddb'])
  expect(fetchJson).not.toHaveBeenCalled()
})
