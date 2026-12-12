# Screener

A user enters a list of symbols, chooses technical conditions (52-week range, moving-average alignment), runs the screen, and gets the matching symbols with a price and sparkline. Clicking a result opens its chart.

## Sub-features

- `screener-input` accepts symbols separated by commas, semicolons, pipes or new lines and counts them in the label `Symbols (N)`.
- `screener-conditions` collapses and expands `CONDITIONS n/3 active`, with each condition toggleable.
- `screener-run` runs and shows `Results` with `N matched` or `No matches`.
- `screener-open-result` opens a result's chart.
- `screener-import` imports a .txt symbol list (browser file upload).
- `screener-clear` resets input and results.

## How to get to it (user POV)

- Click `Screener` in the top bar.
- On the home screen, click the `Screener Find stocks that match your criteria.` tile.

## Driving it with verify-stock

Preconditions:

- Baseline state. No chart is needed.

- **Open.** Run `$V ab find role button click --name "Screener"` (on the home screen this can hit the `Screener Find stocks…` tile instead, which opens the same panel). Heading `Screener` appears with textbox `Symbols (0)` and a disabled `Run Screener`.
- **Enter symbols.** Fill the `Symbols (0)` ref with `"AAPL, MSFT, NVDA"`. The label becomes `Symbols (3)` and `Run Screener` is enabled.
- **Run.** Run `$V ab scrollintoview @<Run Screener ref>` and click it. Wait with `$V ab wait --text "matched"`, which can take up to about 20 s. The sidebar text shows `Results` / `N matched` and one `Click to view <SYM> chart` button per match, each with a price and a date range. N is between 0 and 3. On 2026-12-12, AAPL and MSFT matched.
- **Backend side effect.** The run log shows `POST /stock_history` for each symbol.
- **Open result.** Click `Click to view AAPL chart`. The top bar switches to `AAPL` with real data.
- **No match.** Untick every condition except one and set an impossible threshold, or screen `ZZZZQX`. `No matches` appears, and no error is hidden.
- **Proof.** Run `$V proof screener/aapl-msft-nvda` with results visible.

## Gotchas

- Matches depend on the day's prices. Assert that the count matches the listed buttons, not on specific symbols.
- `Import .txt` needs a real file upload (`$V ab upload @<ref> <file>`). Create the file in the evidence dir, not the repo.
- The results text is not in `snapshot -i`. Read it with `$V ab snapshot -c` or `$V ab eval "document.querySelector('aside, [class*=sidebar]').innerText"`.
