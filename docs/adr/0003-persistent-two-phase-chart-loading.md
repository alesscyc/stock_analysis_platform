# ADR 0003: Persistent Two-Phase Chart Loading

Status: Accepted (supersedes [ADR-0001](./0001-progressive-chart-loading.md))

## Context

Under ADR-0001, chart history had no persistence across browser reloads or server restarts, daily **Backfill** made up to ~15 sequential `yfinance` calls (9 five-year batches with 400-day warm-up overlap plus up to 6 empty-window retries at IPO), weekly/monthly interval switches triggered fresh `yfinance` calls, `/api/prediction` re-downloaded full `period="max"` history, and `chart_only=true` serialized unused screener/ML columns uncompressed while the frontend unmounted the chart and eagerly scanned all Price Patterns and swing zones on every batch. We target a 10x improvement in **Chart load** and **Backfill** performance for a single-user local/Electron deployment while keeping `yfinance` as the sole market-data provider.

## Decision

Adopt a persistent, two-tier, two-phase chart-loading architecture while preserving ADR-0001's core UX guarantees (candlesticks first, **AI prediction** non-blocking, **Viewport preservation**, chart usable on **Partial history**):

- **Two-tier persistent OHLCV cache**:
  - **Browser `IndexedDB`** (LRU, ~200 symbols) for instant repeat/reload **Chart load** using silent stale-while-revalidate (5-minute freshness window).
  - **Python `sqlite3` OHLCV store** (in Electron `userDataDir` or `analysis/cache/`, LRU ~1,000 symbols / ~250 MB) as the single server-side source of truth shared by chart loads, `/api/prediction`, and Screener. Remove Express's duplicate OHLCV `Map` and add per-symbol single-flight request coalescing so concurrent chart, prediction, and pre-warm requests share one `yfinance` fetch.
- **Two-phase chart load**: For an uncached symbol, Phase 1 fetches 2 years of daily **First paint data**; Phase 2 fetches all remaining older daily candles in **one** background `yfinance` request, eliminating 5-year sequential batches and empty-window IPO retries.
- **Compact wire format & client-side indicators**: Compress Express responses (gzip/brotli), vectorize Python serialization (no `iterrows()`), send compact raw OHLCV arrays for `chart_only=true` (stripping unused `Volume_*MA`, `Dollar_Volume`, `52week_*`), and compute `10/20/50/150/200MA` and `vol20MA` client-side.
- **Local resampling**: Derive `1wk` and `1mo` candles locally from cached `1d` bars so interval switching requires zero network calls. If `1wk`/`1mo` is selected before Phase 2 finishes, paint the resampled 2-year slice first and upgrade in-place when Phase 2 completes.
- **Incremental sync & Corporate-action invalidation**: Refresh stale cached symbols with a small overlap window (e.g., last 5 trading days) and inspect `Stock Splits`, `Dividends`, and overlap-bar adjusted `Close` drift (> 0.01%). When a corporate action is detected, invalidate and re-fetch that symbol's **Full history**.
- **Frontend rendering & idle pre-warming**: Keep `<StockChart />` mounted across symbol/interval switches, gate `detectPricePatterns` and linear-time `swingZones` behind their visibility toggles off the first-paint frame, and quietly pre-warm starter tickers and `stockai-watchlist` during idle time.
- **Performance contract** (verified with end-to-end timing instrumentation):
  - Warm **Chart load** (`IndexedDB` hit, including after reload/restart): **≤ 25 ms**
  - Server-cached **Chart load** (`IndexedDB` miss, `sqlite3` hit): **≤ 80 ms**
  - In-session interval switch (`1d` ↔ `1wk` ↔ `1mo`): **≤ 25 ms** (0 network calls once `1d` is loaded)
  - Cold uncached **Chart load**: **≤ 50 ms** client + server overhead above the single `yfinance` round-trip
  - Cold full-history **Backfill**: **1** background `yfinance` request

## Considered Options

- **ADR-0001 sequential 5-year backfill batches + in-memory Maps**: Dropped because it caused 10–15 sequential Yahoo requests per uncached long-history stock, lost all cache on reload/restart, and duplicated cache state between Express and Python.
- **Adding a paid/third-party market-data API**: Rejected to keep the app zero-config and free with `yfinance`.
- **Fetching `1wk` and `1mo` separately from `yfinance`**: Rejected because **Local resampling** from cached `1d` bars makes interval switches instantaneous and eliminates extra network calls and cache keys.
- **Server-side-only SQLite cache (no `IndexedDB`)**: Rejected because browser `IndexedDB` is needed to hit the ≤ 25 ms warm reload target without localhost HTTP round-trips.

## Consequences

- `electron/desktop-paths.js` must pass the SQLite cache path (alongside `MODEL_CACHE_DIR`) in packaged builds.
- `AIChat` continues to receive `10/20/50/150/200MA` from the client-computed series; `ScreenerDialog` (`chart_only=false`) continues to receive `52week_low`, `52week_high`, and `200MA`, now backed by the shared SQLite store.
- Because `yfinance` returns split/dividend-adjusted prices, **Corporate-action invalidation** is required to prevent historical price cliffs when appending incremental bars.
