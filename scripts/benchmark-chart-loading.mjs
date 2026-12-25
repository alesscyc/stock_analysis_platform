#!/usr/bin/env node
// Measures Chart load, interval switching and Backfill in a real browser.
//
//   npm run build --prefix frontend
//   .agents/skills/verify-stock-platform/bin/verify-stock up
//   node scripts/benchmark-chart-loading.mjs [http://127.0.0.1:3101] [out.json]
//
// Every sample is checked before it counts: the chart on screen must be the one
// asked for, from the expected cache tier, with the expected number of requests
// and provider calls. Anything else, including a Backfill or IndexedDB failure,
// ends the run with exit code 1. The server caches must start out empty.
//
// SYMBOLS=TSLA,CRWV,KO changes the order; the first one also pays for whatever
// the freshly started services still have to initialise.
import { execFileSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'

const [base = 'http://127.0.0.1:3101', out] = process.argv.slice(2)
const SYMBOLS = (process.env.SYMBOLS || 'KO,TSLA,CRWV').split(',') // long, medium and recent-IPO history
const SAMPLES = 5
const BROWSER = process.env.AGENT_BROWSER_BIN || 'agent-browser'
const SESSION = `chart-bench-${process.pid}`

function browser(...args) {
  const text = execFileSync(BROWSER, ['--session', SESSION, '--json', ...args], { encoding: 'utf8', timeout: 90000 })
  const reply = JSON.parse(text)
  if (!reply.success) throw new Error(JSON.stringify(reply.error))
  return reply.data?.result
}

// Runs in the page. All times start at the key press or click.
//   commitMs   the DOM shows the requested chart
//   paintMs    the app reports its candles handed to the canvas and painted
//   settledMs  Full history is painted
const HELPERS = `
  window.__pageErrors = []
  addEventListener('error', e => window.__pageErrors.push(e.message))
  addEventListener('unhandledrejection', e => window.__pageErrors.push(String(e.reason)))
  window.__stored = symbol => new Promise((resolve, reject) => {
    const open = indexedDB.open('stockai-ohlcv')
    open.onerror = () => reject(open.error)
    open.onsuccess = () => {
      const db = open.result
      if (!db.objectStoreNames.contains('history')) { db.close(); return resolve(null) }
      const get = db.transaction('history').objectStore('history').get(symbol)
      get.onerror = () => { db.close(); reject(get.error) }
      get.onsuccess = () => { db.close(); resolve(get.result ?? null) }
    }
  })
  window.__bench = async ({ symbol, interval = '1d', load, cold }) => {
    const label = { '1d': 'Daily', '1wk': 'Weekly', '1mo': 'Monthly' }[interval]
    const text = selector => document.querySelector(selector)?.textContent ?? ''
    const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
    const price = () => Number(text('.instrument-price').replace(/[$,\\s]/g, ''))
    const shown = () => text('.instrument-symbol') === symbol && price() > 0
      && text('.topbar-instrument').includes(label) && !document.querySelector('.chart-loading-overlay')
    const measure = name => performance.getEntriesByName(name, 'measure')
      .find(({ detail }) => detail.symbol === symbol && detail.interval === interval)
    const failure = () => window.__pageErrors[0] || text('.chart-load-status .is-warning')
      || (/Unable to load/i.test(text('.app-workspace')) && text('.app-workspace'))
    const until = async (done, what) => {
      for (const deadline = performance.now() + 40000; ;) {
        const value = await done()
        if (value) return value
        if (failure()) throw new Error(what + ': ' + failure())
        if (performance.now() > deadline) throw new Error('timed out waiting for ' + what)
        await sleep(10)
      }
    }
    performance.setResourceTimingBufferSize(5000)
    performance.clearMeasures()
    const predictions = () => performance.getEntriesByType('resource').filter(e => e.name.includes('/api/prediction/' + symbol))
    const predictionsBefore = predictions().length
    const stockCalls = () => performance.getEntriesByType('resource').filter(e => e.name.includes('/api/stock/' + symbol + '?'))
    const before = stockCalls().length
    const input = document.querySelector('.topbar-search input')
    if (load) {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, symbol)
      input.dispatchEvent(new Event('input', { bubbles: true }))
      await new Promise(requestAnimationFrame)
    }
    let start
    const committed = await new Promise((resolve, reject) => {
      const observer = new MutationObserver(() => { if (shown()) finish(resolve, performance.now()) })
      const finish = (settle, value) => { observer.disconnect(); clearTimeout(timer); settle(value) }
      const timer = setTimeout(() => finish(reject, new Error('never shown: ' + (failure() || text('.topbar-instrument')))), 40000)
      observer.observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true })
      start = performance.now()
      if (load) input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
      else [...document.querySelectorAll('.interval-btn')].find(b => b.textContent === label).click()
    })
    const painted = await until(() => measure(load ? 'chart-load' : 'interval-switch'), 'the first paint')
    const first = stockCalls()[before]
    if (!(painted.detail.candles > 0)) throw new Error('painted without candles')

    // Backfill, when there was one, must finish and Full history must be stored.
    const stored = await until(async () => {
      const history = await window.__stored(symbol)
      return history?.complete && !/older history/i.test(text('.chart-load-status')) && history
    }, 'Full history in IndexedDB')
    const calls = stockCalls().slice(before)
    const backfilled = calls.some(e => e.name.includes('start_date=1900-01-01'))
    // The AI prediction needs Full history too and shares the Backfill's provider
    // call, whichever of them asks first.
    if (cold) calls.push(await until(() => predictions()[predictionsBefore], 'the prediction'))
    const settled = backfilled ? await until(() => measure('backfill'), 'the backfilled paint') : painted
    await sleep(50)

    // What is on screen: the stored candles' last close, drawn in candle colours.
    if (Math.abs(price() - Math.round(stored.c.at(-1) * 100) / 100) > 0.0051) throw new Error('shows price ' + price())
    const isCandle = (r, g, b) => (Math.abs(r - 38) + Math.abs(g - 166) + Math.abs(b - 154) < 12)
      || (Math.abs(r - 239) + Math.abs(g - 83) + Math.abs(b - 80) < 12)
    const candlePixels = [...document.querySelectorAll('#lw-chart-container canvas')].reduce((sum, canvas) => {
      if (!canvas.width || !canvas.height) return sum
      const { data } = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height)
      for (let i = 0; i < data.length; i += 4) if (isCandle(data[i], data[i + 1], data[i + 2])) sum += 1
      return sum
    }, 0)
    if (candlePixels < 500) throw new Error('no candles drawn (' + candlePixels + ' pixels)')
    if (failure()) throw new Error(failure())

    const timing = entry => Object.fromEntries((entry?.serverTiming ?? []).map(e => [e.name, e.description || e.duration]))
    const phases = timing(first)
    return {
      commitMs: committed - start, paintMs: painted.startTime + painted.duration - start,
      settledMs: settled.startTime + settled.duration - start,
      source: painted.detail.source ?? 'local', firstCandles: painted.detail.candles, dailyBars: stored.t.length,
      requests: calls.length - (cold ? 1 : 0), providerCalls: calls.reduce((sum, e) => sum + Number(timing(e).provider ?? NaN), 0),
      providerMs: phases.fetch ?? 0, analysisMs: phases.analysis ?? 0, requestMs: first?.duration ?? 0,
      transferKB: calls.reduce((sum, e) => sum + e.encodedBodySize, 0) / 1024,
    }
  }; true`

const evaluate = script => browser('eval', script)
const fresh = () => {
  browser('open', `${base}/`)
  evaluate(HELPERS)
  evaluate('new Promise(resolve => setTimeout(() => resolve(true), 250))')
}
const clearBrowserStorage = () => {
  browser('open', `${base}/api/ib/status`) // same origin without the app holding the database open
  evaluate(`new Promise((resolve, reject) => {
    const request = indexedDB.deleteDatabase('stockai-ohlcv')
    request.onsuccess = () => resolve(true)
    request.onerror = () => reject(request.error)
    request.onblocked = () => reject(new Error('IndexedDB deletion blocked'))
  })`)
}

const rows = []
function record(scenario, options, expected) {
  let sample
  try {
    sample = evaluate(`window.__bench(${JSON.stringify(options)})`)
    for (const [key, allowed] of Object.entries(expected)) {
      if (![allowed].flat().includes(sample[key])) throw new Error(`${key} is ${sample[key]}, expected ${[allowed].flat().join(' or ')}`)
    }
  } catch (error) {
    throw new Error(`${scenario} ${options.symbol}: ${error.message}`, { cause: error })
  }
  for (const [key, value] of Object.entries(sample)) if (typeof value === 'number') sample[key] = Math.round(value * 10) / 10
  rows.push({ scenario, symbol: options.symbol, ...sample })
  console.error(`${scenario} ${options.symbol}: commit ${sample.commitMs} ms, paint ${sample.paintMs} ms`)
}

const times = (count, run) => { for (let i = 0; i < count; i++) run() }
const middle = values => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]

try {
  browser('open', `${base}/api/ib/status`)
  for (const symbol of SYMBOLS) {
    fresh()
    record('cold', { symbol, load: true, cold: true }, { source: 'network', requests: [1, 2], providerCalls: [1, 2] })
    const { providerCalls, requests } = rows.at(-1)
    if (providerCalls !== requests) throw new Error(`cold ${symbol}: ${providerCalls} provider calls for ${requests} requests`)
  }
  for (const symbol of SYMBOLS) {
    times(SAMPLES, () => {
      clearBrowserStorage()
      fresh()
      record('server-cached', { symbol, load: true }, { source: 'network', requests: [1, 2], providerCalls: 0 })
    })
    times(SAMPLES, () => {
      fresh()
      record('warm-reload', { symbol, load: true }, { source: ['memory', 'indexeddb'], requests: 0 })
    })
  }
  const symbol = SYMBOLS[0]
  fresh()
  evaluate(`window.__bench(${JSON.stringify({ symbol, load: true })})`) // the other symbols' runs cleared the storage
  times(SAMPLES, () => {
    for (const interval of ['1wk', '1mo', '1d']) record(`switch-${interval}`, { symbol, interval }, { source: 'local', requests: 0 })
  })
} catch (error) {
  console.error(`FAILED: ${error.message}`)
  process.exitCode = 1
} finally {
  browser('close')
}

const groups = Map.groupBy(rows, row => `${row.scenario} ${row.symbol}`)
console.table([...groups.values()].map(samples => {
  const last = samples.at(-1)
  const spread = key => `${middle(samples.map(row => row[key]))} (max ${Math.max(...samples.map(row => row[key]))})`
  return {
    scenario: last.scenario, symbol: last.symbol, n: samples.length, commitMs: spread('commitMs'), paintMs: spread('paintMs'),
    settledMs: middle(samples.map(row => row.settledMs)), source: [...new Set(samples.map(row => row.source))].join('/'),
    requests: last.requests, providerCalls: last.providerCalls, KB: last.transferKB,
    ...(last.scenario === 'cold' && {
      providerMs: last.providerMs,
      commitOverheadMs: +(last.commitMs - last.providerMs).toFixed(1),
      paintOverheadMs: +(last.paintMs - last.providerMs).toFixed(1),
    }),
  }
}))
if (out) writeFileSync(out, JSON.stringify(rows, null, 1))
