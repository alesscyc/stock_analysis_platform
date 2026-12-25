import { useState } from 'react'
import TradeDialog from './TradeDialog'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '../src/i18n/I18nContext.jsx'
import StockChart from './StockChart'
import useChartRows from '../src/hooks/useChartRows'
import { fromWire } from '../src/candles'
import { createSeriesMarkers } from 'lightweight-charts'
import { detectDoubleBottoms } from './doubleReversal'
import { detectSwingZones } from './swingZones'

// Real detectors, wrapped only to see whether and when they run.
vi.mock('./doubleReversal', async original => {
  const actual = await original()
  return { ...actual, detectDoubleBottoms: vi.fn(actual.detectDoubleBottoms) }
})
vi.mock('./swingZones', async original => {
  const actual = await original()
  return { detectSwingZones: vi.fn(actual.detectSwingZones) }
})

const chartMock = vi.hoisted(() => {
  let chart
  let candleSeries
  let timeScale

  const createSeries = () => ({
    applyOptions: vi.fn(),
    attachPrimitive: vi.fn(),
    coordinateToPrice: vi.fn(y => y),
    createPriceLine: vi.fn(() => ({})),
    priceToCoordinate: vi.fn(price => price),
    removePriceLine: vi.fn(),
    setData: vi.fn(),
  })

  return {
    reset() {
      candleSeries = createSeries()
      timeScale = {
        getVisibleLogicalRange: vi.fn(() => null),
        setVisibleLogicalRange: vi.fn(),
        setVisibleRange: vi.fn(),
        subscribeVisibleLogicalRangeChange: vi.fn(),
        timeToCoordinate: vi.fn(time => ({
          '2026-01-02': 10,
          '2026-01-03': 30,
        })[time] ?? null),
        coordinateToTime: vi.fn(x => ({
          10: '2026-01-02',
          30: '2026-01-03',
        })[x] ?? null),
        width: vi.fn(() => 400),
      }
      chart = {
        addSeries: vi.fn(() => {
          const series = chart.addSeries.mock.calls.length === 1
            ? candleSeries
            : createSeries()
          series.attachPrimitive.mockImplementation(primitive => {
            primitive.attached?.({
              chart,
              series,
              requestUpdate: vi.fn(),
            })
          })
          return series
        }),
        applyOptions: vi.fn(),
        priceScale: vi.fn(() => ({ applyOptions: vi.fn() })),
        remove: vi.fn(),
        resize: vi.fn(),
        subscribeClick: vi.fn(),
        timeScale: vi.fn(() => timeScale),
        unsubscribeClick: vi.fn(),
      }
    },
    createChart: vi.fn(() => chart),
    getTimeScale: () => timeScale,
    getCandleSeries: () => candleSeries,
  }
})

vi.mock('lightweight-charts', () => ({
  CandlestickSeries: Symbol('CandlestickSeries'),
  CrosshairMode: { Normal: 0 },
  HistogramSeries: Symbol('HistogramSeries'),
  LineSeries: Symbol('LineSeries'),
  LineStyle: { Dotted: 1, Solid: 0, Dashed: 2 },
  PriceScaleMode: { Normal: 0, Logarithmic: 1, Percentage: 2, IndexedTo100: 3 },
  createChart: chartMock.createChart,
  createSeriesMarkers: vi.fn(() => ({ setMarkers: vi.fn(), detach: vi.fn() })),
}))

class ResizeObserverStub {
  observe() {}
  disconnect() {}
}

const stockData = [
  { Date: '2026-01-02', Open: 95, High: 105, Low: 90, Close: 100, Volume: 1000 },
  { Date: '2026-01-03', Open: 105, High: 125, Low: 100, Close: 120, Volume: 1200 },
]

function chartElement(data = stockData) {
  return (
    <I18nProvider>
      <StockChart
        stockData={data}
        stockSymbol="AAPL"
        currentInterval="1d"
        onIntervalChange={vi.fn()}
        ibConnected={false}
      />
    </I18nProvider>
  )
}

function renderChart(data) {
  return render(chartElement(data))
}

describe('StockChart drawings', () => {
  beforeEach(() => {
    localStorage.clear()
    chartMock.reset()
    globalThis.ResizeObserver = ResizeObserverStub
  })

  it('detaches markers before destroying their chart on unmount', () => {
    const { unmount } = renderChart()
    const chart = chartMock.createChart.mock.results.at(-1).value
    const markers = createSeriesMarkers.mock.results.at(-1).value
    markers.detach.mockImplementation(() => {
      expect(chart.remove).not.toHaveBeenCalled()
    })
    unmount()
    expect(markers.detach).toHaveBeenCalledOnce()
    expect(chart.remove).toHaveBeenCalledOnce()
  })

  it('draws by drag, selects, and deletes a persisted trend line', () => {
    renderChart()

    const container = document.getElementById('lw-chart-container')
    fireEvent.click(screen.getByRole('button', { name: 'Trend Line' }))
    fireEvent.mouseDown(container, { clientX: 10, clientY: 100 })
    fireEvent.mouseMove(container, { clientX: 30, clientY: 120 })
    fireEvent.mouseUp(window, { clientX: 30, clientY: 120 })

    expect(JSON.parse(localStorage.getItem('stockai-drawings:AAPL'))).toEqual([
      {
        type: 'trendline',
        start: { time: '2026-01-02', price: 100 },
        end: { time: '2026-01-03', price: 120 },
      },
    ])

    fireEvent.mouseDown(container, {
      clientX: 20,
      clientY: 110,
    })
    fireEvent.keyDown(window, { key: 'Delete' })

    expect(JSON.parse(localStorage.getItem('stockai-drawings:AAPL'))).toEqual([])
  })

  it('draws a trend line with click-click', () => {
    renderChart()

    const container = document.getElementById('lw-chart-container')
    fireEvent.click(screen.getByRole('button', { name: 'Trend Line' }))
    fireEvent.mouseDown(container, { clientX: 10, clientY: 100 })
    fireEvent.mouseUp(window, { clientX: 10, clientY: 100 })
    fireEvent.mouseMove(container, { clientX: 30, clientY: 120 })
    fireEvent.mouseDown(container, { clientX: 30, clientY: 120 })
    fireEvent.mouseUp(window, { clientX: 30, clientY: 120 })

    expect(JSON.parse(localStorage.getItem('stockai-drawings:AAPL'))).toEqual([
      {
        type: 'trendline',
        start: { time: '2026-01-02', price: 100 },
        end: { time: '2026-01-03', price: 120 },
      },
    ])
  })

  it('cancels in-progress trend line drawing on right-click', () => {
    renderChart()

    const container = document.getElementById('lw-chart-container')
    const btn = screen.getByRole('button', { name: 'Trend Line' })
    fireEvent.click(btn)
    expect(btn).toHaveAttribute('aria-pressed', 'true')

    fireEvent.mouseDown(container, { clientX: 10, clientY: 100 })
    fireEvent.mouseUp(window, { clientX: 10, clientY: 100 })
    fireEvent.contextMenu(container)

    expect(btn).toHaveAttribute('aria-pressed', 'false')
    expect(JSON.parse(localStorage.getItem('stockai-drawings:AAPL') ?? '[]')).toEqual([])
  })

  it('cancels mid-drag trend line on right mouse button', () => {
    renderChart()

    const container = document.getElementById('lw-chart-container')
    const btn = screen.getByRole('button', { name: 'Trend Line' })
    fireEvent.click(btn)
    fireEvent.mouseDown(container, { clientX: 10, clientY: 100, button: 0 })
    fireEvent.mouseMove(container, { clientX: 30, clientY: 120 })
    // Right-click during drag used to commit via mouseup; must cancel instead
    fireEvent.mouseDown(container, { clientX: 30, clientY: 120, button: 2 })
    fireEvent.mouseUp(window, { clientX: 30, clientY: 120, button: 2 })

    expect(btn).toHaveAttribute('aria-pressed', 'false')
    expect(JSON.parse(localStorage.getItem('stockai-drawings:AAPL') ?? '[]')).toEqual([])
  })

  it('removes a selected trend line with Backspace', () => {
    localStorage.setItem('stockai-drawings:AAPL', JSON.stringify([
      {
        type: 'trendline',
        start: { time: '2026-01-02', price: 100 },
        end: { time: '2026-01-03', price: 120 },
      },
    ]))
    renderChart()

    fireEvent.mouseDown(document.getElementById('lw-chart-container'), {
      clientX: 20,
      clientY: 110,
    })
    fireEvent.keyDown(window, { key: 'Backspace' })

    expect(JSON.parse(localStorage.getItem('stockai-drawings:AAPL'))).toEqual([])
  })

  it('draws a horizontal line with one click', () => {
    renderChart()

    const container = document.getElementById('lw-chart-container')
    fireEvent.click(screen.getByRole('button', { name: 'Horizontal Line' }))
    fireEvent.mouseDown(container, { clientX: 10, clientY: 100 })
    fireEvent.mouseUp(window, { clientX: 10, clientY: 100 })

    expect(JSON.parse(localStorage.getItem('stockai-drawings:AAPL'))).toEqual([
      { type: 'hline', price: 100 },
    ])
  })

  it('draws a rectangle with two points', () => {
    renderChart()

    const container = document.getElementById('lw-chart-container')
    fireEvent.click(screen.getByRole('button', { name: 'Rectangle' }))
    fireEvent.mouseDown(container, { clientX: 10, clientY: 100 })
    fireEvent.mouseMove(container, { clientX: 30, clientY: 120 })
    fireEvent.mouseUp(window, { clientX: 30, clientY: 120 })

    expect(JSON.parse(localStorage.getItem('stockai-drawings:AAPL'))).toEqual([
      {
        type: 'rect',
        start: { time: '2026-01-02', price: 100 },
        end: { time: '2026-01-03', price: 120 },
      },
    ])
  })

  it('draws a price range with two points', () => {
    renderChart()

    const container = document.getElementById('lw-chart-container')
    fireEvent.click(screen.getByRole('button', { name: 'Price Range' }))
    fireEvent.mouseDown(container, { clientX: 10, clientY: 100 })
    fireEvent.mouseMove(container, { clientX: 30, clientY: 120 })
    fireEvent.mouseUp(window, { clientX: 30, clientY: 120 })

    expect(JSON.parse(localStorage.getItem('stockai-drawings:AAPL'))).toEqual([
      {
        type: 'pricerange',
        start: { time: '2026-01-02', price: 100 },
        end: { time: '2026-01-03', price: 120 },
      },
    ])
  })

  it('clears all drawings', () => {
    localStorage.setItem('stockai-drawings:AAPL', JSON.stringify([
      { type: 'hline', price: 100 },
      {
        type: 'trendline',
        start: { time: '2026-01-02', price: 100 },
        end: { time: '2026-01-03', price: 120 },
      },
    ]))
    renderChart()

    fireEvent.click(screen.getByRole('button', { name: 'Clear all drawings' }))

    expect(JSON.parse(localStorage.getItem('stockai-drawings:AAPL'))).toEqual([])
  })
})

describe('StockChart indicators', () => {
  beforeEach(() => {
    localStorage.clear()
    chartMock.reset()
    globalThis.ResizeObserver = ResizeObserverStub
  })

  it('checks moving average indicators by default', () => {
    renderChart()

    fireEvent.click(screen.getByRole('button', { name: /Indicators/i }))

    expect(screen.getByRole('checkbox', { name: '200 MA' })).toBeChecked()
  })

  it('uses one persisted Price Pattern toggle', () => {
    renderChart()

    fireEvent.click(screen.getByRole('button', { name: /Indicators/i }))
    const toggle = screen.getByRole('checkbox', { name: 'Price Pattern' })
    expect(toggle).toBeChecked()

    fireEvent.click(toggle)
    expect(localStorage.getItem('chart-price-pattern-visible')).toBe('false')
  })

  it('migrates the old double-bottom visibility preference', () => {
    localStorage.setItem('chart-double-bottom-visible', 'false')
    renderChart()

    fireEvent.click(screen.getByRole('button', { name: /Indicators/i }))
    expect(screen.getByRole('checkbox', { name: 'Price Pattern' })).not.toBeChecked()
  })
})

describe('StockChart progressive data', () => {
  beforeEach(() => {
    localStorage.clear()
    chartMock.reset()
    globalThis.ResizeObserver = ResizeObserverStub
  })

  const bars = (from, count, price = 100) => Array.from({ length: count }, (_, i) => ({
    Date: new Date(Date.parse(from) + i * 864e5).toISOString().slice(0, 10),
    Open: price, High: price + 2, Low: price - 2, Close: price + 1, Volume: 10, vol20MA: 7, '200MA': price,
  }))
  const element = (data, props = {}) => (
    <I18nProvider>
      <StockChart stockData={data} stockSymbol="AAPL" currentInterval="1d" onIntervalChange={vi.fn()} ibConnected={false} {...props} />
    </I18nProvider>
  )
  const candlesShown = () => chartMock.getCandleSeries().setData.mock.calls.at(-1)?.[0]

  it('keeps the exact viewport when candles are prepended and appended', () => {
    const { rerender } = render(element(bars('2026-01-10', 20)))
    const timeScale = chartMock.getTimeScale()
    expect(timeScale.setVisibleRange).toHaveBeenLastCalledWith({ from: '2026-01-10', to: '2026-01-29' })

    // Zoomed in mid-candle and scrolled past the last one, as a user can.
    timeScale.getVisibleLogicalRange.mockReturnValue({ from: 4.5, to: 27.25 })
    rerender(element(bars('2026-01-05', 27)))
    expect(timeScale.setVisibleLogicalRange).toHaveBeenLastCalledWith({ from: 9.5, to: 32.25 })
    expect(timeScale.setVisibleRange).toHaveBeenCalledTimes(1)
  })

  it('keeps the viewed candles when more new ones arrive than the canvas window holds', () => {
    const { rerender } = render(element(bars('2020-01-01', 700)))
    const viewed = candlesShown().slice(300, 551).map(candle => candle.time)
    const timeScale = chartMock.getTimeScale()
    timeScale.getVisibleLogicalRange.mockReturnValue({ from: 300, to: 550 })
    rerender(element(bars('2020-01-01', 1500)))
    const { from, to } = timeScale.setVisibleLogicalRange.mock.calls.at(-1)[0]
    expect(candlesShown().slice(from, to + 1).map(candle => candle.time)).toEqual(viewed)
    expect(timeScale.setVisibleRange).toHaveBeenCalledTimes(1)
  })

  it.each(['1d', '1wk'])('keeps the viewed %s candles when a refresh more than doubles the history', interval => {
    const step = interval === '1d' ? 1 : 7
    const history = count => {
      const t = Array.from({ length: count * step }, (_, i) => new Date(Date.parse('2001-01-01') + i * 864e5).toISOString().slice(0, 10))
      const values = t.map(() => 1)
      return fromWire({ symbol: 'AAPL', revision: 'r', synced_at: 1, complete: true, warmup: 0, t, o: values, h: values, l: values, c: values, v: values })
    }
    const Chart = ({ shown }) => {
      const { rows } = useChartRows(shown, interval)
      return element(rows, { currentInterval: interval })
    }
    const { rerender } = render(<Chart shown={history(500)} />)
    const viewed = candlesShown().slice(100, 351).map(candle => candle.time)
    const timeScale = chartMock.getTimeScale()
    timeScale.getVisibleLogicalRange.mockReturnValue({ from: 100, to: 350 })
    rerender(<Chart shown={history(1200)} />)
    const { from, to } = timeScale.setVisibleLogicalRange.mock.calls.at(-1)[0]
    expect(candlesShown().slice(from, to + 1).map(candle => candle.time)).toEqual(viewed)
    expect(timeScale.setVisibleRange).toHaveBeenCalledTimes(1)
  })

  it('keeps the viewport when the newest candle disappears', () => {
    const { rerender } = render(element(bars('2026-01-10', 20)))
    const timeScale = chartMock.getTimeScale()
    timeScale.getVisibleLogicalRange.mockReturnValue({ from: 4.5, to: 27.25 })
    rerender(element(bars('2026-01-08', 21)))
    expect(timeScale.setVisibleLogicalRange).toHaveBeenLastCalledWith({ from: 6.5, to: 29.25 })
    expect(timeScale.setVisibleRange).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['symbol', { stockSymbol: 'MSFT', paperOrders: [] }],
    ['account', { accountMode: 'live', paperOrders: [] }],
  ])('abandons an order drag when the %s changes under it', (_what, change) => {
    const onOrderPriceDrag = vi.fn()
    const order = { id: 'o1', symbol: 'AAPL', action: 'BUY', quantity: 1, limitPrice: 50 }
    const paper = { accountMode: 'paper', paperOrders: [order], onOrderPriceDrag }
    const { rerender } = render(element(bars('2026-01-10', 20), paper))
    const chart = document.getElementById('lw-chart-container')
    const press = () => {
      fireEvent.mouseDown(chart, { clientX: 10, clientY: 50, button: 0 })
      fireEvent.mouseMove(chart, { clientX: 10, clientY: 60 })
    }
    press()
    expect(chart).toHaveClass('dragging-order-line')
    rerender(element(bars('2026-01-10', 20), { ...paper, ...change }))
    expect(chart).not.toHaveClass('dragging-order-line')
    expect(chartMock.createChart.mock.results.at(-1).value.applyOptions).toHaveBeenLastCalledWith({ handleScroll: true })
    fireEvent.mouseUp(window, { button: 0 })
    expect(onOrderPriceDrag).not.toHaveBeenCalled()

    rerender(element(bars('2026-01-10', 20), { ...paper, paperOrders: [{ ...order }] }))
    press()
    fireEvent.mouseUp(window, { button: 0 })
    expect(onOrderPriceDrag).toHaveBeenCalledWith(expect.objectContaining({ id: 'o1' }), 60)
  })

  it('adds to the watchlist even when it cannot be saved', () => {
    render(element(bars('2026-01-10', 20)))
    const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('quota') })
    fireEvent.click(screen.getByRole('button', { name: /Watchlist/ }))
    setItem.mockRestore()
    expect(screen.getByText(/Added/i)).toBeInTheDocument()
  })

  it('attaches decades of older candles only when the view or a drawing reaches them', () => {
    const { rerender } = render(element(bars('2000-01-01', 5000)))
    expect(candlesShown().length).toBeLessThan(1000)
    expect(candlesShown().at(-1).time).toBe('2013-09-08')

    const timeScale = chartMock.getTimeScale()
    const [onPan] = timeScale.subscribeVisibleLogicalRangeChange.mock.calls[0]
    const drawnBefore = candlesShown()
    act(() => onPan({ from: 300, to: 550 }))
    expect(candlesShown()).toBe(drawnBefore)

    const shown = candlesShown().length
    timeScale.getVisibleLogicalRange.mockReturnValue({ from: 20, to: 270 })
    act(() => onPan({ from: 20, to: 270 }))
    expect(candlesShown()).toHaveLength(5000)
    const shift = 5000 - shown
    expect(timeScale.setVisibleLogicalRange).toHaveBeenLastCalledWith({ from: 20 + shift, to: 270 + shift })

    rerender(element(bars('2000-01-01', 5000), { stockSymbol: 'MSFT' }))
    expect(candlesShown().length).toBeLessThan(1000)

    localStorage.setItem('stockai-drawings:KO', JSON.stringify([{
      type: 'trendline', start: { time: '2005-01-01', price: 100 }, end: { time: '2013-01-01', price: 101 },
    }]))
    rerender(element(bars('2000-01-01', 5000), { stockSymbol: 'KO' }))
    expect(candlesShown()[0].time <= '2005-01-01').toBe(true)
  })

  it('can be created before any stock is selected, leaving nothing behind', () => {
    const idle = { stockSymbol: undefined, orderPreview: null }
    const { rerender } = render(element([], idle))
    rerender(element([], idle))
    expect(Object.keys(localStorage).filter(key => key.startsWith('stockai-drawings'))).toEqual([])
    rerender(element(bars('2026-01-10', 20)))
    expect(candlesShown()).toHaveLength(20)
  })

  it('stays mounted through a switch, showing no old candles while loading', () => {
    chartMock.createChart.mockClear()
    const { rerender } = render(element([], { loading: true }))
    expect(screen.getByText('Loading market data…')).toBeInTheDocument()
    rerender(element(bars('2026-01-10', 20)))
    expect(screen.queryByText('Loading market data…')).not.toBeInTheDocument()
    expect(candlesShown()).toHaveLength(20)

    rerender(element([], { stockSymbol: 'MSFT', loading: true }))
    expect(candlesShown()).toEqual([])
    expect(screen.getByText('Loading market data…')).toBeInTheDocument()

    chartMock.getTimeScale().getVisibleLogicalRange.mockReturnValue({ from: 1, to: 2 })
    rerender(element(bars('2025-03-01', 5), { stockSymbol: 'MSFT' }))
    expect(chartMock.getTimeScale().setVisibleRange).toHaveBeenLastCalledWith({ from: '2025-03-01', to: '2025-03-05' })
    expect(chartMock.getTimeScale().setVisibleLogicalRange).not.toHaveBeenCalled()
    expect(chartMock.createChart).toHaveBeenCalledTimes(1)
  })

  it('drops the previous symbol\'s live position and orders immediately on a switch', async () => {
    vi.stubGlobal('fetch', vi.fn(url => Promise.resolve({ ok: true, json: async () => (url === '/api/portfolio'
      ? [{ symbol: 'AAPL', avgCost: 42, quantity: 1 }] : []) })))
    const live = { ibConnected: true, accountMode: 'live' }
    const { rerender } = render(element(bars('2026-01-10', 20), live))
    const series = chartMock.getCandleSeries()
    await waitFor(() => expect(series.createPriceLine).toHaveBeenCalledWith(expect.objectContaining({ price: 42 })))
    fetch.mockImplementation(() => new Promise(() => {}))
    rerender(element([], { ...live, stockSymbol: 'MSFT', loading: true }))
    const removed = series.removePriceLine.mock.calls.map(([line]) => line)
    expect(series.createPriceLine.mock.results.every(({ value }) => removed.includes(value))).toBe(true)
    vi.unstubAllGlobals()
  })

  describe('overlays', () => {
    const toggle = name => {
      fireEvent.click(screen.getByRole('button', { name: /Indicators/i }))
      fireEvent.click(screen.getByRole('checkbox', { name }))
    }
    const idle = () => act(() => new Promise(resolve => setTimeout(resolve, 120)))

    beforeEach(() => {
      detectDoubleBottoms.mockClear()
      detectSwingZones.mockClear()
    })

    it('are never computed while hidden, then computed when turned on', async () => {
      localStorage.setItem('chart-price-pattern-visible', 'false')
      localStorage.setItem('chart-swing-visible', 'false')
      const { rerender } = render(element(bars('2026-01-10', 20)))
      rerender(element(bars('2026-01-05', 25)))
      await idle()
      expect(detectDoubleBottoms).not.toHaveBeenCalled()
      expect(detectSwingZones).not.toHaveBeenCalled()

      toggle('Price Pattern')
      await waitFor(() => expect(detectDoubleBottoms).toHaveBeenCalledTimes(1))
      expect(detectSwingZones).not.toHaveBeenCalled()
    })

    it('run after the candles are on screen, once per settled update', async () => {
      const { rerender } = render(element(bars('2026-01-10', 20)))
      expect(candlesShown()).toHaveLength(20)
      expect(detectDoubleBottoms).not.toHaveBeenCalled()
      expect(detectSwingZones).not.toHaveBeenCalled()
      rerender(element(bars('2026-01-05', 25)))
      await waitFor(() => expect(detectDoubleBottoms).toHaveBeenCalled())
      await idle()
      expect(detectDoubleBottoms).toHaveBeenCalledTimes(1)
      expect(detectDoubleBottoms.mock.calls[0][0]).toHaveLength(25)
      expect(detectSwingZones).toHaveBeenCalledTimes(1)
    })
  })
})

function OrderPreviewHarness() {
  const [preview, setPreview] = useState(null)
  const [open, setOpen] = useState(true)
  const [priceChange, setPriceChange] = useState(null)
  return <I18nProvider>
    <StockChart stockData={stockData} stockSymbol="AAPL" currentInterval="1d"
      ibConnected={false} orderPreview={open ? preview : null} onPreviewPriceDrag={setPriceChange} />
    <TradeDialog isOpen={open} onClose={() => setOpen(false)} stockSymbol="AAPL"
      ibConnected={false} onPreviewChange={setPreview} previewPriceChange={priceChange} />
  </I18nProvider>
}

describe('draft order price lines', () => {
  it('updates entry and bracket lines while typing and clears disabled or closed previews', () => {
    localStorage.clear()
    chartMock.reset()
    globalThis.ResizeObserver = ResizeObserverStub
    render(<OrderPreviewHarness />)
    const series = chartMock.getCandleSeries()
    const activePrices = () => series.createPriceLine.mock.calls
      .filter((_, index) => !series.removePriceLine.mock.calls.some(
        ([line]) => line === series.createPriceLine.mock.results[index].value,
      )).map(([options]) => options.price)

    fireEvent.change(screen.getByLabelText('Price (USD)'), { target: { value: '100' } })
    expect(activePrices()).toEqual([100])
    fireEvent.click(document.getElementById('trade-bracket-toggle-input'))
    fireEvent.change(screen.getByLabelText('Take Profit (USD)'), { target: { value: '120' } })
    fireEvent.change(screen.getByLabelText('Stop Loss (USD)'), { target: { value: '90' } })
    expect(activePrices()).toEqual([100, 90, 120])
    fireEvent.change(screen.getByLabelText('Price (USD)'), { target: { value: '105' } })
    expect(activePrices()).toEqual([105, 90, 120])
    fireEvent.change(screen.getByLabelText('Stop Loss (USD)'), { target: { value: '-1' } })
    expect(activePrices()).toEqual([105, 120])
    fireEvent.click(document.getElementById('trade-bracket-toggle-input'))
    expect(activePrices()).toEqual([105])
    fireEvent.click(screen.getByRole('button', { name: 'Close', exact: true }))
    expect(activePrices()).toEqual([])
  })
})

describe('drag draft exits', () => {
  beforeEach(() => {
    localStorage.clear()
    chartMock.reset()
    globalThis.ResizeObserver = ResizeObserverStub
  })

  it.each(['Buy', 'Sell'])('creates and adjusts %s exits using buttons and changes entry by dragging its line', (action) => {
    const submit = vi.fn()
    vi.stubGlobal('fetch', submit)
    render(<OrderPreviewHarness />)
    fireEvent.click(screen.getByRole('button', { name: action.toUpperCase(), exact: true }))
    fireEvent.change(screen.getByLabelText('Price (USD)'), { target: { value: '100' } })
    const chart = document.getElementById('lw-chart-container')
    const drag = (from, to) => {
      fireEvent.mouseDown(chart, { clientX: 10, clientY: from, button: 0 })
      fireEvent.mouseMove(chart, { clientX: 10, clientY: to })
      fireEvent.mouseUp(window, { clientX: 10, clientY: to, button: 0 })
    }
    const loss = action === 'Buy' ? 80 : 120
    const profit = action === 'Buy' ? 120 : 80
    fireEvent.mouseDown(screen.getByRole('button', { name: /Drag to set stop loss/ }), { button: 0 })
    fireEvent.mouseMove(chart, { clientX: 10, clientY: loss })
    fireEvent.mouseUp(window, { button: 0 })
    expect(screen.getByLabelText('Stop Loss (USD)')).toHaveValue(loss)
    expect(document.getElementById('trade-bracket-toggle-input')).toBeChecked()
    fireEvent.mouseDown(screen.getByRole('button', { name: /Drag to set take profit/ }), { button: 0 })
    fireEvent.mouseMove(chart, { clientX: 10, clientY: profit })
    fireEvent.mouseUp(window, { button: 0 })
    expect(screen.getByLabelText('Take Profit (USD)')).toHaveValue(profit)
    drag(loss, loss + 2)
    expect(screen.getByLabelText('Stop Loss (USD)')).toHaveValue(loss + 2)
    drag(100, 105)
    expect(screen.getByLabelText('Price (USD)')).toHaveValue(105)
    expect(screen.getByLabelText('Take Profit (USD)')).toHaveValue(profit)
    expect(screen.getByLabelText('Stop Loss (USD)')).toHaveValue(loss + 2)
    expect(submit).not.toHaveBeenCalled()
    vi.unstubAllGlobals()
  })
})
