# Paper trading

With IB disconnected, the app is in Paper Mode. A user opens the order ticket from a chart, places a limit order against the browser-local Paper Account ($100,000 starting cash), and sees the fill in Account Overview. Paper Orders never reach IB.

## Sub-features

- `paper-ticket` opens `ORDER TICKET · PAPER` for the charted symbol with the price prefilled.
- `paper-buy` places a BUY and shows `Order submitted: Buy N SYM @ $P`.
- `paper-holding` shows the position under Account Overview → HOLDINGS and reduces cash.
- `paper-orders` lists the order under the `ORDERS` tab.
- `paper-validation` rejects empty or zero shares and invalid prices inline.
- `paper-limits` disables bracket exits for SELL and IOC/FOK in Paper Mode.

## How to get to it (user POV)

- Load a chart, then click `TRADE` in the chart toolbar.
- Open `Account Overview / Orders` in the top bar to see the result.

## Driving it with verify-stock

Preconditions:

- Baseline state with AAPL charted (see [chart.md](./chart.md)). The trading-mode status reads `PAPER`.
- `$V ab storage local stockai-paper-account-v1` shows `"cash":100000,"holdings":{},"orders":[]`, or is empty before the first trade.

- **Open ticket.** Run `$V ab find role button click --name "TRADE"`. The sidebar shows `ORDER TICKET · PAPER`, heading `AAPL`, spinbutton `PRICE (USD)` prefilled with the last close, an empty spinbutton `SHARES`, and combobox `TIME IN FORCE` set to `Day`.
- **Validation.** Leave `SHARES` empty and click `Place Order`. An inline shares error appears and storage is unchanged.
- **Buy.** Run `$V ab snapshot -i`, then `$V ab fill @<SHARES ref> 1`, `$V ab scrollintoview @<Place Order ref>`, and `$V ab click @<Place Order ref>`. Wait with `$V ab wait --text "submitted"`. Feedback reads `Order submitted: Buy 1 AAPL @ $<price>`.
- **Storage side effect.** Run `$V ab storage local stockai-paper-account-v1`. `cash` dropped by the price, `holdings.AAPL.quantity` is `1`, and `orders[0]` is `{"id":"paper:1","action":"BUY","status":"Filled",...}`.
- **Holding view.** Run `$V ab find role button click --name "Close"` and then `$V ab find role button click --name "Account Overview / Orders"`. The region `Account Overview / Orders` has row `Load AAPL chart` with `1`, the average cost, and `US$` market value.
- **Orders tab.** Run `$V ab find role tab click --name "ORDERS"`. The AAPL BUY appears as filled.
- **Isolation check.** Run `$V api ib/status`. It returns `{"connected":false}`. After `eval "$($V env)"`, `grep -E "\[ib\] (Connected|Next order id|Open order)" "$VERIFY_RUN_DIR/backend.log"` prints nothing, so IB never connected and no IB order exists.
- **Proof.** Run `$V proof trade/paper-buy` after the feedback appears, and `$V proof trade/paper-holding` with the account panel open.

## Gotchas

- At small viewports the floating `AI Chat` shell sits over `Place Order`, and a click silently does nothing. Always `scrollintoview` first and keep the 1440x1000 viewport from `$V open`.
- The top bar shows `Live IB orders may remain active` next to `PAPER`. That is expected when IB is offline and is not an error.
- The Paper Account lives in this browser session only. It is lost on `$V down`, which is fine. Never seed it by writing localStorage.
- Never run this against a live IB connection. The helper forces IB offline, so don't override `IB_*`.
