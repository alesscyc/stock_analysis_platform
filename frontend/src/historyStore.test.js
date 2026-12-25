import { IDBFactory } from 'fake-indexeddb'
import { beforeEach, describe, expect, it } from 'vitest'
import { fromWire } from './candles'
import { createHistoryStore } from './historyStore'

const history = (symbol, close = 1) => fromWire({
  symbol, revision: 'r', synced_at: 1, complete: true, warmup: 0,
  t: ['2026-01-02'], o: [1], h: [2], l: [0.5], c: [close], v: [10],
})

describe('browser history store', () => {
  let indexedDB
  let time
  const open = (options = {}) => createHistoryStore({ indexedDB, now: () => ++time, ...options })

  beforeEach(() => {
    indexedDB = new IDBFactory()
    time = 0
  })

  it('returns a stored history after a reload, unchanged', async () => {
    await open().put(history('AAPL', 7))
    const reloaded = open()
    expect(reloaded.peek('AAPL')).toBeUndefined()
    // Plain arrays: the fake database clones typed arrays into another realm.
    const plain = ({ o, h, l, c, v, ...rest }) => ({ ...rest, bars: [o, h, l, c, v].map(column => Array.from(column)) })
    expect(plain(await reloaded.get('AAPL'))).toEqual(plain(history('AAPL', 7)))
    expect(plain(reloaded.peek('AAPL'))).toEqual(plain(history('AAPL', 7)))
    expect(await reloaded.get('NOPE')).toBeUndefined()
  })

  it('evicts the least recently used symbol beyond its limit', async () => {
    const store = open({ maxSymbols: 2 })
    await store.put(history('A'))
    await store.put(history('B'))
    await open({ maxSymbols: 2 }).get('A')
    await store.put(history('C'))
    const reloaded = open()
    expect(await reloaded.get('B')).toBeUndefined()
    expect(await reloaded.get('A')).toBeDefined()
    expect(await reloaded.get('C')).toBeDefined()
  })

  it('evicts scanned symbols before ones the user opened', async () => {
    const store = open({ maxSymbols: 2 })
    await store.put(history('OPENED'))
    await store.put(history('OPENED'), { opened: false })
    await store.put(history('SCAN1'), { opened: false })
    await store.put(history('SCAN2'), { opened: false })
    expect(await open().get('OPENED')).toBeDefined()
  })

  it('preloads the most recently used histories so they are ready synchronously', async () => {
    const store = open()
    for (const symbol of ['A', 'B', 'C']) await store.put(history(symbol))
    await store.put(history('SCANNED'), { opened: false })
    const reloaded = open({ maxInMemory: 2 })
    await reloaded.preload()
    expect(['A', 'B', 'C'].map(symbol => Boolean(reloaded.peek(symbol)))).toEqual([false, true, true])
    // The newest of them survives longest in memory.
    await reloaded.put(history('D'))
    expect(reloaded.peek('C')).toBeDefined()
    await expect(createHistoryStore({ indexedDB: undefined }).preload()).resolves.toBeUndefined()
  })

  it('finds histories another tab saved after this one preloaded', async () => {
    const store = open()
    await store.preload()
    await open().put(history('OTHER'))
    expect(await store.get('OTHER')).toBeDefined()
  })

  it('drops an evicted symbol from memory as well', async () => {
    const store = open({ maxSymbols: 1 })
    await store.put(history('A'))
    await store.put(history('B'))
    expect(store.peek('A')).toBeUndefined()
    expect(store.peek('B')).toBeDefined()
  })

  it('never records a use for a symbol whose bars are gone', async () => {
    const store = open({ maxSymbols: 2 })
    await store.put(history('A'))
    await open({ maxSymbols: 1 }).put(history('B')) // another tab evicts A
    expect(await store.get('A')).toBeDefined() // still in this tab's memory
    await new Promise(resolve => setTimeout(resolve, 20))
    // A bookkeeping-only A would count against the limit and push B out.
    await store.put(history('C'))
    expect(await open().get('B')).toBeDefined()
  })

  it('can be asked for a symbol without counting that as a use', async () => {
    const store = open({ maxSymbols: 2 })
    await store.put(history('A'))
    await store.put(history('B'))
    const idle = open({ maxSymbols: 2 })
    expect([await idle.has('A'), await idle.has('NOPE')]).toEqual([true, false])
    await store.put(history('C'))
    expect(await open().has('A')).toBe(false)
  })

  it('bounds the in-memory layer without losing persisted histories', async () => {
    const store = open({ maxInMemory: 1 })
    await store.put(history('A'))
    await store.put(history('B'))
    expect(store.peek('A')).toBeUndefined()
    expect(await store.get('A')).toBeDefined()
  })

  it('keeps working in memory when IndexedDB is missing or broken', async () => {
    const broken = { open() { throw new Error('denied') } }
    for (const factory of [undefined, broken]) {
      const store = createHistoryStore({ indexedDB: factory })
      await store.put(history('A'))
      expect(await store.get('A')).toBeDefined()
      expect(await store.get('B')).toBeUndefined()
    }
  })

  it('works in memory when even reading window.indexedDB throws', async () => {
    const original = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB')
    Object.defineProperty(globalThis, 'indexedDB', { configurable: true, get() { throw new DOMException('denied', 'SecurityError') } })
    try {
      const store = createHistoryStore()
      await store.preload()
      await store.put(history('A'))
      expect(await store.get('A')).toBeDefined()
    } finally {
      if (original) Object.defineProperty(globalThis, 'indexedDB', original)
      else delete globalThis.indexedDB
    }
  })
})
