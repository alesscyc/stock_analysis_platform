const DB_NAME = 'stockai-ohlcv'
const BARS = 'history'
const USAGE = 'usage' // kept apart so an access never rewrites the bars; same keys as BARS

const result = request => new Promise((resolve, reject) => {
  request.onsuccess = () => resolve(request.result)
  request.onerror = () => reject(request.error)
})

const committed = transaction => new Promise((resolve, reject) => {
  transaction.oncomplete = () => resolve()
  transaction.onerror = transaction.onabort = () => reject(transaction.error)
})

function openDatabase(indexedDB, onClose) {
  const request = indexedDB.open(DB_NAME, 1)
  request.onupgradeneeded = () => {
    request.result.createObjectStore(BARS, { keyPath: 'symbol' })
    request.result.createObjectStore(USAGE, { keyPath: 'symbol' }).createIndex('usedAt', 'usedAt')
  }
  return result(request).then(db => {
    // Let another tab upgrade or delete the database.
    db.onversionchange = () => {
      db.close()
      onClose()
    }
    return db
  })
}

/**
 * Browser tier of the OHLCV cache: LRU histories in IndexedDB behind a small
 * in-memory layer. Storage failures never surface; the entry is then a miss.
 *
 * preload()     warm the in-memory layer after a reload
 * peek(symbol)  in-memory only, synchronous
 * get(symbol)   memory, then IndexedDB; counts as a use
 * has(symbol)   whether get() would find it, without counting as a use
 * put(history)  `opened: false` marks data the user has not looked at, which
 *               is the first to be evicted
 */
export function createHistoryStore({
  indexedDB, maxSymbols = 200, maxInMemory = 20, now = Date.now,
} = {}) {
  const memory = new Map()
  let database = null
  let connected = null // what `database` resolved to

  const db = () => {
    // Merely reading the global throws where storage is blocked.
    database ??= Promise.resolve()
      .then(() => openDatabase(indexedDB ?? globalThis.indexedDB, () => { database = connected = null }))
      .then(connection => (connected = connection))
    return database
  }

  const remember = history => {
    memory.delete(history.symbol)
    memory.set(history.symbol, history)
    if (memory.size > maxInMemory) memory.delete(memory.keys().next().value)
  }

  const recordUse = async symbol => {
    try {
      const transaction = (await db()).transaction([BARS, USAGE], 'readwrite')
      const done = committed(transaction)
      // Another tab may have evicted the bars this tab still has in memory.
      if (await result(transaction.objectStore(BARS).getKey(symbol))) {
        transaction.objectStore(USAGE).put({ symbol, usedAt: now() })
      }
      await done
    } catch { /* only the eviction order is affected */ }
  }

  const evict = async transaction => {
    const usage = transaction.objectStore(USAGE)
    const excess = await result(usage.count()) - maxSymbols
    if (excess <= 0) return []
    const symbols = await result(usage.index('usedAt').getAllKeys(null, excess))
    for (const symbol of symbols) {
      usage.delete(symbol)
      transaction.objectStore(BARS).delete(symbol)
    }
    return symbols
  }

  return {
    peek: symbol => memory.get(symbol),

    /** Read the most recently used histories into memory ahead of need. */
    async preload() {
      try {
        const transaction = (await db()).transaction([BARS, USAGE])
        const symbols = await result(transaction.objectStore(USAGE).index('usedAt').getAllKeys())
        const histories = await Promise.all(symbols.slice(-maxInMemory)
          .map(symbol => result(transaction.objectStore(BARS).get(symbol))))
        for (const history of histories) {
          if (history && !memory.has(history.symbol)) remember(history)
        }
      } catch { /* get() will try again */ }
    },

    async get(symbol) {
      const known = memory.get(symbol)
      if (known) {
        remember(known)
        void recordUse(symbol)
        return known
      }
      try {
        // Awaiting an open database would put the lookup behind the render that
        // React has scheduled for the same key press.
        const connection = connected ?? await db()
        const history = await result(connection.transaction(BARS).objectStore(BARS).get(symbol))
        if (!history) return undefined
        remember(history)
        void recordUse(symbol)
        return history
      } catch {
        return undefined
      }
    },

    async has(symbol) {
      if (memory.has(symbol)) return true
      try {
        return Boolean(await result((await db()).transaction(BARS).objectStore(BARS).getKey(symbol)))
      } catch {
        return false
      }
    },

    async put(history, { opened = true } = {}) {
      remember(history)
      try {
        const transaction = (await db()).transaction([BARS, USAGE], 'readwrite')
        const done = committed(transaction)
        transaction.objectStore(BARS).put(history)
        const usage = transaction.objectStore(USAGE)
        if (opened) usage.put({ symbol: history.symbol, usedAt: now() })
        else if (!await result(usage.getKey(history.symbol))) usage.put({ symbol: history.symbol, usedAt: 0 })
        const [evicted] = await Promise.all([evict(transaction), done])
        for (const symbol of evicted) memory.delete(symbol)
      } catch { /* quota, private mode: memory still has it */ }
    },
  }
}
