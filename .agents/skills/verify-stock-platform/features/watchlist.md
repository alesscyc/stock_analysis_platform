# Watchlist

A user keeps a list of followed symbols with live price and daily change, adds them from the chart or from the watchlist's own search, opens a chart by clicking a row, and removes entries.

## Sub-features

- `watchlist-add-chart` adds the charted symbol with the chart-toolbar `Watchlist` button.
- `watchlist-add-search` adds via textbox `Search symbol to add to watchlist`.
- `watchlist-quotes` shows a price and change percentage per row.
- `watchlist-open` loads a row's chart.
- `watchlist-remove` removes an entry with `Remove <SYM>`.

## How to get to it (user POV)

- Click `Watchlist` in the top bar or the home-screen `Watchlist ...` tile to open the panel.
- Click `Watchlist` in the chart toolbar to add the current symbol.

## Driving it with verify-stock

Preconditions:

- AAPL is charted. `$V ab storage local stockai-watchlist` is empty or `[]`.

- **Add from chart.** `$V ab snapshot -i` lists two `button "Watchlist"` entries. The later one, after `TRADE`, is the chart toolbar's. Click its ref. `$V ab storage local stockai-watchlist` returns `[{"symbol":"AAPL"}]`.
- **Open panel.** Click the top-bar `Watchlist` ref (the earlier one). Heading `Watchlist` appears with a row button `AAPL $<price> <±x.xx%> Remove AAPL`.
- **Add from search.** Fill `Search symbol to add to watchlist` with `MSFT` and pick or press Enter. A `MSFT` row appears and storage lists both symbols.
- **Open row.** Click the `MSFT` row. The chart switches to `MSFT`.
- **Remove.** Click `Remove AAPL`. The row disappears and storage no longer contains AAPL.
- **Proof.** Run `$V proof watchlist/aapl-msft` with the panel open, before removal.

## Gotchas

- `Watchlist` names both the top-bar panel toggle and the chart's add button. Pick by position in the snapshot, not by name.
- Watchlist search autocomplete needs a Finnhub key (`VERIFY_COPY_ENV=1`). Without one, rely on Enter with an exact ticker.
- Quotes refresh on an interval, so the price text changes between snapshots.
