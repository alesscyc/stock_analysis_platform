const WATCHLIST_STORAGE_KEY = 'stockai-watchlist'

export function saveWatchlist(list) {
  try {
    localStorage.setItem(WATCHLIST_STORAGE_KEY, JSON.stringify(list))
  } catch {
    // Keep the watchlist usable when browser storage is unavailable.
  }
}

export function loadWatchlist() {
  try {
    const parsed = JSON.parse(localStorage.getItem(WATCHLIST_STORAGE_KEY))
    if (!Array.isArray(parsed)) return []
    // Entries were plain strings before descriptions were stored.
    return parsed
      .map(item => (typeof item === 'string' ? { symbol: item, description: '' } : item))
      .filter(item => item && item.symbol)
  } catch {
    return []
  }
}
