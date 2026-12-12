# Backtest

A user defines buy and sell rules (close vs. moving average or fixed number), an exit mode, a signal-check cadence, capital, and a range, then runs it against the currently charted symbol. They see return, Sharpe, max drawdown, CAGR, win rate, P/L factor, trade count, a trade table, and cost markers on the chart.

## Sub-features

- `backtest-rules` sets the BUY WHEN / SELL WHEN rows (source, operator, target, period).
- `backtest-exit` chooses `Sell All Immediately` or `DCA Out (Gradual)` with DCA periods.
- `backtest-run` runs and shows the metric tiles and trade table.
- `backtest-edit` uses `Edit Strategy` to return to the form, and `Run Again` reruns it.
- `backtest-persist` keeps the strategy in browser storage (`bt_strategy`) across reloads.

## How to get to it (user POV)

- Click `Backtest` in the top bar, or the home-screen `Backtest Put a strategy to the historical test.` tile.
- It runs against the symbol on the chart, so load one first.

## Driving it with verify-stock

Preconditions:

- AAPL is charted (see [chart.md](./chart.md)).

- **Open.** Run `$V ab find role button click --name "Backtest"`. Heading `Backtest` appears with defaults: BUY WHEN `Close Price > Moving Average (200)`, SELL WHEN `Close Price < Moving Average (200)`, `DCA Out (Gradual)` with `3`, `Monthly (First Trading Day)`, capital `10000`, range `2 Years`.
- **Run.** Run `$V ab find role button click --name "Run Backtest"`. Use `scrollintoview` on the ref first if the click does nothing. Wait with `$V ab wait --text "SHARPE"`. Tiles show `RETURN`, `SHARPE`, `MAX DD`, `CAGR`, `WIN RATE`, `P/L FACTOR`, `TRADES`, `AVG RETURN`. The table lists BUY/SELL rows whose count matches `TRADES`, and the chart shows `Cost` markers.
- **Backend side effect.** `grep -c "POST /backtest" "$VERIFY_RUN_DIR/backend.log"` goes up by one per run.
- **Edit and rerun.** Click `Edit Strategy`, change `2 Years` to `5 Years` with `$V ab select @<range ref> "5 Years"`, and run. The metrics change and the trade dates extend further back.
- **Persistence.** After `$V ab reload`, `$V ab storage local bt_strategy` holds the edited range.
- **Proof.** Run `$V proof backtest/aapl-default` with the metrics visible.

## Gotchas

- `Run Backtest` sits at the bottom of the sidebar, where the AI Chat shell covered it at the default viewport. Use the viewport from `$V open`.
- The sidebar close button is named just `Close`, the same as other panels. Use the ref.
- Results depend on today's data. Assert on structure and consistency (rows vs. `TRADES`), not exact percentages.
