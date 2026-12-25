// Daily candle history in columnar form, and the chart rows derived from it.
//
// A history is { symbol, revision, complete, warmup, syncedAt, t, o, h, l, c, v }:
// `t` holds ISO dates, the rest are Float64Arrays. `complete` means it is Full
// history; until then the first `warmup` candles only seed moving averages.
// `syncedAt` is when the server fetched the latest candles, so that freshness is
// counted once and not again in every tier.

const PRICE_MA_PERIODS = [10, 20, 50, 150, 200]
const COLUMNS = ['o', 'h', 'l', 'c', 'v']
const DAY_MS = 24 * 60 * 60 * 1000

export function fromWire(payload) {
  if (!Array.isArray(payload?.t)) throw new Error('Unexpected chart response')
  return {
    symbol: payload.symbol,
    revision: payload.revision,
    complete: payload.complete,
    // Nothing older can follow Full history, so there is nothing to hold back.
    warmup: payload.complete ? 0 : payload.warmup,
    syncedAt: Math.floor(payload.synced_at * 1000) || 0,
    t: payload.t,
    ...Object.fromEntries(COLUMNS.map(key => [key, Float64Array.from(payload[key])])),
  }
}

/** Full history from row objects, such as those Screener already downloaded. */
export function fromRows(symbol, rows, { revision = '', syncedAt = 0 } = {}) {
  const bars = rows.filter(row => row?.Date)
  const column = name => Float64Array.from(bars, row => Number(row[name]))
  return {
    symbol, revision, complete: true, warmup: 0, syncedAt,
    t: bars.map(row => row.Date),
    o: column('Open'), h: column('High'), l: column('Low'), c: column('Close'), v: column('Volume'),
  }
}

/** All sessions of both; `newer` wins where they share one. */
export function joinHistory(older, newer) {
  let keep = older.t.length
  while (keep > 0 && older.t[keep - 1] >= newer.t[0]) keep -= 1
  // Merge the few overlapping sessions, take everything before them as it is.
  const tail = []
  for (let i = keep, j = 0; i < older.t.length || j < newer.t.length;) {
    if (j === newer.t.length || older.t[i] < newer.t[j]) tail.push([older, i++])
    else {
      if (older.t[i] === newer.t[j]) i += 1
      tail.push([newer, j++])
    }
  }
  const joined = {
    ...newer,
    complete: older.complete,
    warmup: older.complete ? 0 : older.warmup,
    t: older.t.slice(0, keep).concat(tail.map(([source, index]) => source.t[index])),
  }
  for (const key of COLUMNS) {
    const values = new Float64Array(joined.t.length)
    values.set(older[key].subarray(0, keep))
    tail.forEach(([source, index], offset) => { values[keep + offset] = source[key][index] })
    joined[key] = values
  }
  return joined
}

function weekStart(date) {
  const day = Date.parse(date) / DAY_MS // day 0 was a Thursday
  return day - (((day + 3) % 7) + 7) % 7
}

const resampled = new WeakMap() // history -> { interval: bars }, so switching back is free

function resample(daily, interval) {
  if (!resampled.has(daily)) resampled.set(daily, {})
  return resampled.get(daily)[interval] ??= resampleBars(daily, interval)
}

function resampleBars(daily, interval) {
  const size = daily.t.length
  const bars = { t: [], o: [], h: [], l: [], c: [], v: [], warmup: 0 }
  let current = null
  let last = -1
  for (let i = 0; i < size; i++) {
    const period = interval === '1wk' ? weekStart(daily.t[i]) : daily.t[i].slice(0, 7)
    if (period !== current) {
      current = period
      last += 1
      bars.t.push(interval === '1wk' ? new Date(period * DAY_MS).toISOString().slice(0, 10) : `${period}-01`)
      bars.o.push(daily.o[i])
      bars.h.push(daily.h[i])
      bars.l.push(daily.l[i])
      bars.c.push(daily.c[i])
      bars.v.push(daily.v[i])
    } else {
      if (daily.h[i] > bars.h[last]) bars.h[last] = daily.h[i]
      if (daily.l[i] < bars.l[last]) bars.l[last] = daily.l[i]
      bars.c[last] = daily.c[i]
      bars.v[last] += daily.v[i]
    }
    // Warm-up candles complete the first visible week or month.
    if (i === daily.warmup) bars.warmup = last
  }
  return bars
}

const toCents = value => Math.round(value * 100) / 100

/** Simple moving average of values[from…]; null until a full window exists. */
function movingAverage(values, period, from, round) {
  const averages = new Array(values.length - from).fill(null)
  const start = Math.max(0, from - period + 1)
  let sum = 0
  for (let i = start; i < values.length; i++) {
    sum += values[i]
    if (i - start >= period) sum -= values[i - period]
    if (i >= from && i >= period - 1) averages[i - from] = round(sum / period)
  }
  return averages
}

/**
 * Chart rows for an interval, newest `limit` only but in any case all from the
 * date `since` on. Moving averages are the same whatever the limit; `truncated`
 * says whether older rows were left out.
 */
export function buildRows(history, interval, limit = Infinity, since = null) {
  const bars = interval === '1d' ? history : resample(history, interval)
  let from = Math.max(bars.warmup, bars.t.length - limit)
  while (since && from > bars.warmup && bars.t[from - 1] >= since) from -= 1
  const averages = PRICE_MA_PERIODS.map(period => movingAverage(bars.c, period, from, toCents))
  const volumeAverage = movingAverage(bars.v, 20, from, Math.round)
  const rows = new Array(bars.t.length - from)
  for (let i = 0; i < rows.length; i++) {
    const at = from + i
    rows[i] = {
      Date: bars.t[at], Open: bars.o[at], High: bars.h[at], Low: bars.l[at], Close: bars.c[at], Volume: bars.v[at],
      '10MA': averages[0][i], '20MA': averages[1][i], '50MA': averages[2][i],
      '150MA': averages[3][i], '200MA': averages[4][i], vol20MA: volumeAverage[i],
    }
  }
  return { rows, truncated: from > bars.warmup }
}
