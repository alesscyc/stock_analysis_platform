# StockAI verification map

This directory is the maintained source for verifying the user-facing behavior of the Stock Analysis Platform web UI. Read this index before driving the app, then use the matching feature file as the recipe.

## Baseline preconditions

- `V=.agents/skills/verify-stock-platform/bin/verify-stock`, run from the repo root.
- `$V up` has succeeded and `$V doctor --network` prints `doctor: healthy`. IB is `{"connected":false}` and the trading-mode status reads `PAPER`.
- `$V open /` shows heading `Start with a symbol.` in a fresh session: empty watchlist, Paper Account at `$100,000` cash, English UI.
- Network egress to Yahoo Finance works. Every feature below needs real market data.
- Never drive an instance this run did not start.

## Driving conventions

- Run browser actions through `$V ab ...`. Re-run `$V ab snapshot -i` after every page change, because `@eN` refs go stale.
- Prefer `find role <role> click --name "<name>"`. Use refs for unnamed comboboxes and for duplicated names (`Search`, `Close`, `Watchlist`).
- Before clicking a button low in the right sidebar, `$V ab scrollintoview <ref>`. `$V open` already sets the 1440x1000 viewport that keeps the AI Chat shell clear of it.
- Wait on outcomes: `$V ab wait --text "..."` or a snapshot, never a fixed sleep. Yahoo calls and model training take 2-20 s.
- State is browser-local per session. A new run starts clean, so no restore step is needed beyond `$V down`.

## Proof and skip reporting

- Capture the user action and the resulting state with `$V proof <feature>/<step>` (PNG, ARIA tree, console/errors).
- A mutation's proof includes a read-only second view: `$V ab storage local <key>`, another panel, or the backend log line.
- A proof with a `DEMO` badge or page errors in `console.txt` is a failure.
- Record the feature ID and entry point with every artifact.
- Report an unreachable path with the attempted command and the unmet precondition. Do not report a skipped entry point as verified through a different path.

## Feature entry contract

Each feature file starts with an H1 title and one paragraph describing the user-visible behavior. It then has exactly four H2 sections in this order: `Sub-features`, `How to get to it (user POV)`, `Driving it with verify-stock`, and `Gotchas`. The `Driving` section starts with `Preconditions:` and pairs each user action with an exact command and an observable result. Keep implementation details out.

## Features

- [Chart a symbol](./chart.md) covers search, starter tickers, intervals, the AI signal, and fundamentals.
- [Paper trading](./paper-trade.md) covers the order ticket, Paper Order fills, holdings and orders in Account Overview.
- [Screener](./screener.md) covers symbol entry, conditions, matched results, and opening a result's chart.
- [Backtest](./backtest.md) covers strategy rules, running against the current symbol, metrics, and trades.
- [Watchlist](./watchlist.md) covers adding from the chart and from the panel search, live quotes, and removal.

Not yet mapped: indicators, drawings, AI chat (needs `VERIFY_COPY_ENV=1` and a working provider), settings, Live Mode/IB (never drive with real credentials).
