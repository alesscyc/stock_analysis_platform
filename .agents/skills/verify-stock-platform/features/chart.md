# Chart a symbol

A user picks a ticker and sees its candlestick chart with moving averages, volume, price-pattern overlays, the latest price, an AI BUY/SELL signal with confidence, and optional fundamentals. They can switch between daily, weekly and monthly bars.

## Sub-features

- `chart-search` loads a symbol from the top-bar `Search` textbox (Enter or an autocomplete pick).
- `chart-starter` loads a symbol from the home screen's starter buttons.
- `chart-interval` switches `Daily` / `Weekly` / `Monthly`, resampled in the browser without a request.
- `chart-signal` shows `AI Signal` BUY/SELL with a confidence percentage.
- `chart-fundamentals` toggles the fundamentals panel.
- `chart-invalid` shows a clear no-data error for an unknown ticker.

## How to get to it (user POV)

- Type a ticker in the top-bar search and press Enter, or pick an autocomplete row. Autocomplete needs a Finnhub key, so use `VERIFY_COPY_ENV=1`.
- Click `AAPL`, `MSFT`, `NVDA` or `SPY` under `Start with a symbol.`
- Click a holding row, screener result, or watchlist row (covered in those features).

## Driving it with verify-stock

Preconditions:

- Baseline state. `$V open /` shows `Start with a symbol.`

- **Search entry.** Run `$V ab snapshot -i`, find `textbox "Search"`, then `$V ab fill @<ref> "AAPL"` and `$V ab press Enter`. Wait with `$V chart-ready AAPL`. The top bar shows `AAPL`, a `$` price, `Interval Daily`, `AI Signal BUY|SELL · NN.NN%`, and a non-zero `Data Points` count (about 11,500 for AAPL daily). There is no `DEMO` badge.
- **Starter entry.** From `$V open /`, run `$V ab find role button click --name "MSFT"`. `$V chart-ready MSFT` prints a top bar with `MSFT` and the same fields.
- **Interval.** Run `$V ab find role button click --name "Weekly"` then `$V chart-ready AAPL`, and repeat for `Monthly` and `Daily`. `INTERVAL` in the printed top bar follows each click and `Data Points` drops (about 2,400 weekly and 550 monthly for AAPL) and comes back. `console.txt` has no `Object is disposed` errors.
- **Signal side effect.** Run `grep "POST /prediction\|POST /stock_history" "$VERIFY_RUN_DIR/backend.log"` after `eval "$($V env)"`. The calls that served the chart are listed.
- **Fundamentals.** Run `$V ab find role button click --name "Show fundamentals"`. A fundamentals panel appears and the button becomes `Hide fundamentals`. Dividend yield for AAPL is under 1%, not tens of percent.
- **Invalid ticker.** Search `ZZZZQX` and press Enter. A clear no-data error appears, with no chart and no `DEMO` badge.
- **Proof.** Run `$V proof chart/aapl-daily`. The PNG shows `AAPL`, the price, the signal, and the candles.

## Gotchas

- `Search` names both the textbox and a search button, so `find role textbox --name Search` errors. Use the snapshot ref.
- If the backend or Yahoo fails, the app shows generated NVDA mock data with a `DEMO` badge. That is a failed run, not a pass.
- Chart axis month labels follow the browser locale and may render as `2月` even with the English UI.
- The chart loads in stages: the first 500 bars with `AI analyzing…` and `Loading older history…`, then the full history and signal. A symbol already in IndexedDB skips the older-history stage and makes no `/api/stock` request for five minutes. The canvas holds the newest 600 candles until you pan or zoom towards older ones; `Data Points` always counts all of them. A proof taken before `$V chart-ready` shows a half-loaded state.
- The first prediction for a symbol trains a model (several seconds). Later loads use the run's private model cache.
