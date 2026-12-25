import { setImmediate } from 'node:timers'
import 'fake-indexeddb/auto'
import { IDBFactory } from 'fake-indexeddb'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import App from './App'

let chartMounts = 0
vi.mock('../component/StockChart', async () => {
  const { useEffect } = await import('react')
  return {
    default: function StockChart({ stockData, stockSymbol, currentInterval, onIntervalChange, loading }) {
      useEffect(() => { chartMounts += 1 }, [])
      return (
        <div data-testid="chart">
          <output>{stockSymbol} {currentInterval} {loading ? 'loading' : `${stockData.length} from ${stockData[0]?.Date}`}</output>
          <data data-testid="last-row" value={JSON.stringify(stockData.at(-1) ?? null)} />
          {['1d', '1wk', '1mo'].map(value => <button key={value} onClick={() => onIntervalChange(value)}>{value}</button>)}
        </div>
      )
    },
  }
})

const weekdays = (from, to) => {
  const days = []
  for (let ms = Date.parse(from); ms <= Date.parse(to); ms += 864e5) {
    if (![0, 6].includes(new Date(ms).getUTCDay())) days.push(new Date(ms).toISOString().slice(0, 10))
  }
  return days
}

// Behaves like Express + the analysis service: two-year First paint data with
// warm-up candles, date windows, and a revision per adjustment of the prices.
function createServer() {
  const server = {
    requests: [], held: [], fail: () => false, hold: () => false,
    revision: 'r1', price: 10, stale: false, syncedAt: () => Date.now(), days: weekdays('2016-01-04', '2026-08-12'),
    stockRequests: symbol => server.requests.filter(url => url.startsWith(`/api/stock/${symbol ?? ''}`)),
    async release() {
      await act(async () => { server.held.splice(0).forEach(resolve => resolve()); await Promise.resolve() })
    },
  }
  const respond = url => {
    const { pathname, searchParams } = new URL(url, 'http://localhost')
    if (pathname === '/api/ib/status') return { connected: false }
    if (pathname.startsWith('/api/prediction/')) return { status: 'success', recommendation: 'BUY', confidence: 80 }
    if (!pathname.startsWith('/api/stock/')) return {}
    expect(searchParams.get('chart_only')).toBe('true')
    expect(searchParams.get('interval')).toBe('1d')
    const { days } = server
    const start = searchParams.get('start_date')
    let first = 0
    let last = days.length
    let warmup = 0
    if (start) {
      first = days.findIndex(day => day >= start)
      last = days.filter(day => day < searchParams.get('end_date')).length
    } else if (searchParams.get('date_range') === '2y') {
      const visible = days.findIndex(day => day >= '2024-08-12')
      warmup = Math.min(200, Math.max(visible, 0))
      first = Math.max(visible, 0) - warmup
    }
    const t = days.slice(first, last)
    return {
      symbol: pathname.split('/').pop(), revision: server.revision, synced_at: server.syncedAt() / 1000, complete: first === 0, stale: server.stale, warmup, t,
      o: t.map(() => server.price), h: t.map(() => server.price + 2), l: t.map(() => server.price - 1),
      c: t.map(() => server.price + 1), v: t.map(() => 100),
    }
  }
  vi.stubGlobal('fetch', vi.fn((url, options) => {
    server.requests.push(url)
    return new Promise((resolve, reject) => {
      options?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')))
      const settle = () => {
        if (server.fail(url)) reject(new Error('provider down'))
        else resolve({ ok: true, json: async () => respond(url) })
      }
      if (server.hold(url)) server.held.push(settle)
      else settle()
    })
  }))
  return server
}

const isBackfill = url => url.includes('start_date=1900-01-01')
const search = symbol => {
  const input = screen.getByPlaceholderText(/Search ticker/i)
  fireEvent.change(input, { target: { value: symbol } })
  fireEvent.keyDown(input, { key: 'Enter' })
}
const shows = text => waitFor(() => expect(screen.getByTestId('chart').querySelector('output')).toHaveTextContent(text))
const lastRow = () => JSON.parse(screen.getByTestId('last-row').getAttribute('value'))
const reload = () => { cleanup(); render(<App />) }
// Let IndexedDB writes finish before a simulated reload.
const settle = () => act(() => new Promise(resolve => setTimeout(resolve, 30)))

const TWO_YEARS = weekdays('2024-08-12', '2026-08-12').length
const ALL = weekdays('2016-01-04', '2026-08-12').length

let server
let now
beforeEach(() => {
  chartMounts = 0
  localStorage.clear()
  vi.stubGlobal('indexedDB', new IDBFactory())
  now = Date.parse('2026-08-12T15:00:00Z')
  vi.spyOn(Date, 'now').mockImplementation(() => now)
  server = createServer()
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('Two-phase chart load', () => {
  it('shows two years first, then prepends Full history from one background request', async () => {
    server.hold = url => isBackfill(url) || url.includes('/api/prediction/')
    render(<App />)
    search('KO')
    await shows(`KO 1d ${TWO_YEARS} from 2024-08-12`)
    expect(lastRow()['200MA']).toBe(11)
    expect(await screen.findByText('Loading older history…')).toBeInTheDocument()
    expect(screen.getByText('AI analyzing…')).toBeInTheDocument()

    await server.release()
    await shows(`KO 1d ${ALL} from 2016-01-04`)
    expect(screen.queryByText('Loading older history…')).not.toBeInTheDocument()
    const [firstPaint, backfill, ...rest] = server.stockRequests()
    expect(firstPaint).toContain('date_range=2y')
    expect(backfill).toContain('end_date=2023-11-06') // the oldest warm-up candle
    expect(rest).toEqual([])
  })

  it('makes no backfill request for a recent IPO', async () => {
    server.days = weekdays('2025-03-28', '2026-08-12')
    render(<App />)
    search('IPO')
    await shows(`IPO 1d ${server.days.length} from 2025-03-28`)
    await settle()
    expect(server.stockRequests()).toHaveLength(1)
    expect(screen.queryByText(/older history|partially/)).not.toBeInTheDocument()
  })

  it('shows a listing inside the warm-up window from its first candle without another request', async () => {
    server.days = weekdays('2024-02-01', '2026-08-12')
    render(<App />)
    search('ARM')
    await shows(`ARM 1d ${server.days.length} from 2024-02-01`)
    fireEvent.click(screen.getByText('1mo'))
    await shows('ARM 1mo 31 from 2024-02-01')
    await settle()
    expect(server.stockRequests()).toHaveLength(1)
  })

  it('keeps Partial history usable when Backfill fails and retries on the next visit', async () => {
    server.fail = isBackfill
    render(<App />)
    search('KO')
    expect(await screen.findByText('History partially loaded')).toBeInTheDocument()
    await shows(`KO 1d ${TWO_YEARS} from 2024-08-12`)
    server.fail = () => false
    search('KO')
    await shows(`KO 1d ${ALL} from 2016-01-04`)
    expect(server.stockRequests().map(isBackfill)).toEqual([false, true, true])
  })

  it('discards a backfill that arrives after another symbol was selected', async () => {
    server.hold = url => isBackfill(url) && url.includes('/KO')
    render(<App />)
    search('KO')
    await shows('KO 1d')
    await screen.findByText('Loading older history…')
    search('MSFT')
    await shows(`MSFT 1d ${ALL}`)
    await server.release()
    await settle()
    await shows(`MSFT 1d ${ALL}`)
  })

  it('starts over when prices were re-adjusted between the two phases', async () => {
    server.hold = isBackfill
    render(<App />)
    search('KO')
    await screen.findByText('Loading older history…')
    server.revision = 'r2'
    server.price = 5
    server.hold = () => false
    await server.release()
    await shows(`KO 1d ${ALL}`)
    expect(lastRow().Close).toBe(6)
  })

  it('reports an unknown symbol', async () => {
    server.days = []
    render(<App />)
    search('NOPE')
    expect(await screen.findByText(/Unable to load/i)).toBeInTheDocument()
    expect(screen.queryByTestId('chart')).not.toBeVisible()
  })
})

describe('warm Chart load', () => {
  const loadOnce = async () => {
    render(<App />)
    search('KO')
    await shows(`KO 1d ${ALL}`)
    await settle()
    server.requests.length = 0
  }

  it('paints from browser storage after a reload without a candle request', async () => {
    await loadOnce()
    reload()
    search('KO')
    await shows(`KO 1d ${ALL}`)
    expect(server.stockRequests()).toEqual([])
  })

  it('counts freshness from the provider fetch, not from arrival in the browser', async () => {
    const fetchedAt = now - 4 * 60 * 1000
    server.syncedAt = () => fetchedAt
    await loadOnce()
    now += 2 * 60 * 1000
    server.syncedAt = () => now
    search('KO')
    await waitFor(() => expect(server.stockRequests()).toHaveLength(1))
    expect(server.stockRequests()[0]).toContain('start_date=2026-08-06')
  })

  it('paints stale candles at once and syncs recent bars silently', async () => {
    await loadOnce()
    reload()
    now += 24 * 60 * 60 * 1000
    server.days = weekdays('2016-01-04', '2026-08-13')
    server.hold = url => url.startsWith('/api/stock/')
    search('KO')
    await shows(`KO 1d ${ALL}`)
    expect(screen.queryByText(/older history|refresh failed/i)).not.toBeInTheDocument()
    await waitFor(() => expect(server.held).toHaveLength(1))
    await server.release()
    await shows(`KO 1d ${ALL + 1} from 2016-01-04`)
    expect(server.stockRequests()).toHaveLength(1)
    expect(server.stockRequests()[0]).toContain('start_date=2026-08-06') // five-bar overlap
  })

  it('replaces the whole history after Corporate-action invalidation', async () => {
    await loadOnce()
    now += 6 * 60 * 1000
    server.revision = 'r2'
    server.price = 5
    server.hold = url => url.includes('date_range=max') && !url.includes('start_date')
    search('KO')
    await waitFor(() => expect(server.held).toHaveLength(1))
    await shows(`KO 1d ${ALL}`) // old candles stay up until all new ones are here
    expect(lastRow().Close).toBe(11)
    await server.release()
    await waitFor(() => expect(lastRow()['200MA']).toBe(6))
    await shows(`KO 1d ${ALL}`)
  })

  it('keeps showing cached candles when the refresh fails or the provider is down', async () => {
    await loadOnce()
    now += 6 * 60 * 1000
    server.fail = url => url.startsWith('/api/stock/')
    search('KO')
    expect(await screen.findByText('Recent data refresh failed')).toBeInTheDocument()
    await shows(`KO 1d ${ALL}`)

    server.fail = () => false
    server.stale = true
    reload()
    search('KO')
    expect(await screen.findByText('Recent data refresh failed')).toBeInTheDocument()
    server.stale = false
    search('KO')
    await waitFor(() => expect(screen.queryByText('Recent data refresh failed')).not.toBeInTheDocument())
  })
})

describe('interval switching', () => {
  it('resamples locally with no request of any kind', async () => {
    render(<App />)
    search('KO')
    await shows(`KO 1d ${ALL}`)
    await settle()
    const before = server.requests.filter(url => url !== '/api/ib/status').length
    fireEvent.click(screen.getByText('1wk'))
    await shows(`KO 1wk ${Math.ceil(ALL / 5)} from 2016-01-04`)
    expect(lastRow().Volume).toBe(300) // Monday to Wednesday
    fireEvent.click(screen.getByText('1mo'))
    await shows('KO 1mo 128 from 2016-01-01')
    fireEvent.click(screen.getByText('1d'))
    await shows(`KO 1d ${ALL}`)
    expect(server.requests.filter(url => url !== '/api/ib/status')).toHaveLength(before)
  })

  it('shows the resampled two-year slice before Backfill and upgrades it in place', async () => {
    server.hold = isBackfill
    render(<App />)
    search('KO')
    await screen.findByText('Loading older history…')
    fireEvent.click(screen.getByText('1mo'))
    await shows('KO 1mo 25 from 2024-08-01')
    expect(screen.getByText('Loading older history…')).toBeInTheDocument()
    await server.release()
    await shows('KO 1mo 128 from 2016-01-01')
    expect(server.stockRequests()).toHaveLength(2)
  })

  it('opens the next stock directly on the chosen interval from daily candles', async () => {
    render(<App />)
    search('KO')
    await shows(`KO 1d ${ALL}`)
    fireEvent.click(screen.getByText('1wk'))
    server.hold = isBackfill
    search('MSFT')
    await shows('MSFT 1wk 105 from 2024-08-12')
    await screen.findByText('Loading older history…')
    await server.release()
    await shows(`MSFT 1wk ${Math.ceil(ALL / 5)}`)
    expect(server.stockRequests('MSFT')).toHaveLength(2)
  })
})

it('creates the chart while the start page is idle, hidden until a stock is selected', async () => {
  render(<App />)
  expect(await screen.findByTestId('chart')).not.toBeVisible()
  expect(screen.getByRole('button', { name: 'AAPL' })).toBeVisible()
  search('KO')
  await shows(`KO 1d ${ALL}`)
  expect(screen.getByTestId('chart')).toBeVisible()
  expect(chartMounts).toBe(1)
})

it('keeps one chart mounted across symbols and intervals, without stale candles while loading', async () => {
  render(<App />)
  search('KO')
  await shows(`KO 1d ${ALL}`)
  server.hold = url => url.includes('/api/stock/MSFT')
  search('MSFT')
  await shows('MSFT 1d loading')
  expect(lastRow()).toBeNull()
  server.hold = () => false
  await server.release()
  await shows(`MSFT 1d ${ALL}`)
  fireEvent.click(screen.getByText('1wk'))
  await shows('MSFT 1wk')
  expect(chartMounts).toBe(1)
})

describe('work after the first paint', () => {
  let frames
  const paint = () => act(async () => {
    frames.splice(0).forEach(callback => callback?.())
    await new Promise(resolve => setTimeout(resolve, 20))
  })
  const background = () => server.requests.filter(url => isBackfill(url) || /prediction|fundamentals/.test(url))
  const measures = name => performance.getEntriesByName(name, 'measure').map(({ detail }) => detail)

  beforeEach(() => {
    performance.clearMeasures()
    frames = []
    vi.stubGlobal('requestAnimationFrame', callback => frames.push(callback))
    vi.stubGlobal('cancelAnimationFrame', id => { frames[id - 1] = undefined })
  })

  it('waits for the candles to be painted before anything else is requested or timed', async () => {
    render(<App />)
    search('KO')
    await shows('KO 1d')
    await settle()
    expect(background()).toEqual([])
    expect(measures('chart-load')).toEqual([])
    await paint()
    expect(background().map(url => url.split('/')[2]).sort()).toEqual(['fundamentals', 'prediction', 'stock'])
    expect(measures('chart-load')).toEqual([{ symbol: 'KO', interval: '1d', source: 'network', candles: TWO_YEARS }])
    expect(measures('backfill')).toEqual([])
    await settle()
    expect(measures('backfill')).toEqual([])
    await paint() // the newest candles, then all of them
    await shows(`KO 1d ${ALL}`)
    await paint()
    expect(measures('backfill')).toEqual([{ symbol: 'KO', interval: '1d', candles: ALL }])
  })

  it('times a repeated selection of the stock already on screen', async () => {
    render(<App />)
    for (let visit = 0; visit < 2; visit++) {
      search('KO')
      await shows('KO 1d')
      await paint()
      await paint()
    }
    expect(measures('chart-load').map(({ source }) => source)).toEqual(['network', 'memory'])
  })

  it('drops the timing and requests of a selection replaced before its paint', async () => {
    render(<App />)
    search('KO')
    await shows(`KO 1d ${TWO_YEARS}`)
    search('MSFT')
    await shows(`MSFT 1d ${TWO_YEARS}`)
    fireEvent.click(screen.getByText('1wk'))
    fireEvent.click(screen.getByText('1mo'))
    await paint()
    expect(measures('chart-load').map(({ symbol }) => symbol)).toEqual(['MSFT'])
    expect(measures('interval-switch').map(({ interval }) => interval)).toEqual(['1mo'])
    expect(background().some(url => url.includes('KO'))).toBe(false)
  })
})

it('resamples the GitHub Pages demo like any other stock', async () => {
  window.history.pushState({}, '', '/stock_analysis_platform/')
  try {
    render(<App />)
    fireEvent.click(screen.getByRole('button', { name: 'NVDA' }))
    await shows('NVDA 1d 1')
    const daily = Number(screen.getByTestId('chart').querySelector('output').textContent.split(' ')[2])
    fireEvent.click(screen.getByText('1mo'))
    await shows('NVDA 1mo')
    const monthly = Number(screen.getByTestId('chart').querySelector('output').textContent.split(' ')[2])
    expect(daily).toBeGreaterThan(150)
    expect(monthly).toBeLessThan(11)
    expect(screen.getByText(/80|BUY/, { selector: '.instrument-value' })).toBeInTheDocument()
    expect(server.requests).toEqual([])
  } finally {
    window.history.pushState({}, '', '/')
  }
})

describe('idle pre-warming', () => {
  // Real IndexedDB turns have to run between the faked timers.
  // One act() per step, as React only commits, and the chart only paints, after it.
  const advance = async ms => {
    for (let elapsed = 0; elapsed < ms; elapsed += 500) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(500)
        for (let turn = 0; turn < 10; turn++) await new Promise(resolve => setImmediate(resolve))
      })
    }
  }
  const warmed = () => server.stockRequests().map(url => url.split('?')[0].split('/').pop())

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'requestAnimationFrame', 'cancelAnimationFrame'] })
    localStorage.setItem('stockai-watchlist', JSON.stringify([{ symbol: 'AMD' }, 'aapl', { symbol: '^BAD' }]))
  })
  afterEach(() => vi.useRealTimers())

  it('loads starter and watchlist symbols one at a time once idle, then opens them instantly', async () => {
    render(<App />)
    await advance(1000)
    expect(warmed()).toEqual([])
    server.hold = url => url.startsWith('/api/stock/')
    await advance(5000)
    expect(warmed()).toEqual(['AAPL'])
    server.hold = () => false
    await server.release()
    await advance(20000)
    expect(warmed()).toEqual(['AAPL', 'MSFT', 'NVDA', 'SPY', 'AMD'])
    expect(server.requests.some(url => /prediction|fundamentals/.test(url))).toBe(false)

    server.hold = url => url.startsWith('/api/stock/')
    await act(async () => search('AMD'))
    expect(screen.getByTestId('chart').querySelector('output')).toHaveTextContent(`AMD 1d ${TWO_YEARS}`)
  })

  it('yields to a selection and resumes only after it has fully loaded', async () => {
    server.hold = url => url.startsWith('/api/stock/')
    render(<App />)
    await advance(5000)
    expect(warmed()).toEqual(['AAPL'])
    const [, options] = fetch.mock.calls.find(([url]) => url.startsWith('/api/stock/AAPL'))
    await act(async () => search('KO'))
    expect(options.signal.aborted).toBe(true)
    await advance(30000)
    expect(warmed()).toEqual(['AAPL', 'KO'])
    server.hold = () => false
    await server.release()
    await advance(30000)
    expect(warmed().slice(3)).toEqual(['AAPL', 'MSFT', 'NVDA', 'SPY', 'AMD'])
  })

  it('stays out of the way of a silent refresh and of interval switches', async () => {
    server.hold = url => /stock\/(AAPL|MSFT|NVDA|SPY|AMD)/.test(url)
    render(<App />)
    await act(async () => search('KO'))
    await advance(2000)
    fireEvent.click(screen.getByText('1wk'))
    await advance(2500)
    expect(warmed()).toEqual(['KO', 'KO']) // the switch restarted the wait
    await advance(1500)
    expect(warmed()).toEqual(['KO', 'KO', 'AAPL'])

    now += 6 * 60 * 1000
    server.hold = url => url.startsWith('/api/stock/')
    await act(async () => search('KO'))
    await advance(10000)
    expect(warmed()).toEqual(['KO', 'KO', 'AAPL', 'KO']) // refresh still pending
  })
})
