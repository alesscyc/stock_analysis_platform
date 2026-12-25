---
name: verify-stock-platform
description: Launch and drive the Stock Analysis Platform (StockAI) web UI the way a user does — React/Vite frontend, Express API, FastAPI/yfinance analysis service — in an isolated instance with IB forced offline, then capture screenshot/ARIA/console proof. Use to prove a UI, API or analysis change works in the real app, to reproduce a bug end to end, or whenever "verify it in the browser" comes up for this repo.
---

# Verify the Stock Analysis Platform

The user-facing surface is the **web UI** (search a ticker → chart, AI signal, indicators, drawings, screener, backtest, watchlist, paper trading, AI chat). Secondary surfaces: the Express API (`/api/...`) and the Electron shell (`electron/`, not covered here — it wraps the same UI served by Express).

Everything goes through one helper. Run it from the repo root:

```bash
V=.agents/skills/verify-stock-platform/bin/verify-stock
```

## Launch

```bash
$V up        # ~10-30 s; prints VERIFY_* exports when ready
```

`up` starts, each in its own process group:

- `node backend/server.js` on **:3101**, which spawns FastAPI on **:8101**
- Vite on **http://127.0.0.1:5273** (`--strictPort`), proxying `/api` to :3101

Ready means all three answer; `up` waits for that and prints `verify-stock: ready: ...`. On failure it tails the log and tells you to run `$V down`.

Isolation built into `up`, so a run never touches the user's own dev instance or data:

- Ports 3101/8101/5273, not the user's 3001/8000/5173. Override with `VERIFY_BACKEND_PORT`, `VERIFY_PYTHON_PORT`, `VERIFY_VITE_PORT` before `up`. `up` refuses if any port is already in use. It never takes over or kills a process it didn't start. (On this machine an unrelated service holds :3001, so the default dev ports can't be used anyway.)
- **IB is forced offline** (`IB_HOST=127.0.0.1 IB_PORT=9` as process env, which `backend/.env` can't override). The app sits in Paper Mode and no order can reach a real Gateway/TWS. Never remove this.
- Private `ENV_FILE` (empty by default), `MODEL_CACHE_DIR` and `OHLCV_CACHE_DIR` under the run dir, so AI-connection saves and retrained models don't land in `backend/.env` or `analysis/model_cache/`. `VERIFY_COPY_ENV=1 $V up` copies `backend/.env` minus `IB_*` lines when you need Finnhub autocomplete or AI chat.
- Browser: each run gets its own agent-browser session (`verify-stock-<run id>`), a fresh profile with empty localStorage. The user's real browser state (watchlist, drawings, paper account) is never touched.

Only one run is active at a time (state file `.tmp/verify-stock/current`). For a second concurrent instance, use a separate worktree with different `VERIFY_*_PORT` values.

The run serves the working tree as it was at `up`. Vite hot-reloads frontend edits, but backend/Python edits need `$V down && $V up`.

## Doctor

Run this first, and again whenever anything looks off:

```bash
$V doctor            # read-only; add --network to also fetch /api/price/AAPL from Yahoo
```

It checks that both pids are alive, that each port is owned by this run's process group, that FastAPI answers, that Vite proxies `/api` to this backend, that IB is `{"connected":false}`, and that HEAD hasn't moved since `up` (it warns if so). Anything other than `doctor: healthy` means don't drive the instance. Fix it or restart it.

## Drive

The harness is **agent-browser**, via `$V ab <args>`. It always uses this run's session; never call bare `agent-browser` against it. The helper finds the binary even when the global `agent-browser` symlink is broken (it is on this machine). `AGENT_BROWSER_BIN` overrides it.

```bash
$V open /                       # opens UI_URL, sets viewport 1440x1000, waits for network idle
$V ab snapshot -i               # interactive elements with @eN refs (refs die on every re-render)
$V ab fill @e12 "AAPL"; $V ab press Enter
$V ab find role button click --name "Screener"
$V ab storage local stockai-paper-account-v1   # read browser-local state
$V chart-ready AAPL             # wait for a full chart load; fails on DEMO/load warnings
$V api ib/status                # GET through the Vite proxy, prints body + HTTP code
```

Stable handles (accessible names, English UI by default):

- Top bar: textbox `Search`, buttons `Screener`, `Backtest`, `Watchlist`, `Account Overview / Orders`, `Settings`, status `Trading mode` (shows `PAPER`), `Show fundamentals`.
- Home: heading `Start with a symbol.`, starter buttons `AAPL` `MSFT` `NVDA` `SPY`.
- Chart toolbar: `Daily` `Weekly` `Monthly`, drawing tools `Cursor` `Trend Line` `Horizontal Line` `Ray` `Rectangle` `Price Range` `Clear all drawings`, `TRADE`, `Watchlist`, `Indicators`.
- Floating: `Open AI chat`.

Prefer `find role ... --name` for named buttons. It is a substring match, and adding `--exact` makes it match nothing in agent-browser 0.27, so leave it off. `wait --text` matches text as rendered after CSS uppercasing: top-bar labels are `INTERVAL`, `AI SIGNAL`, `DATA POINTS`, and `DATA POINTS` already appears while only the first 500 bars are in. After loading or re-interval-ing a chart, wait with `$V chart-ready AAPL`, which blocks until the AI signal and older history have finished, prints the top bar, and fails on a `DEMO` badge or a load warning. Use snapshot refs for unnamed comboboxes and duplicated names: `Search` names both the textbox and a button, so `find role textbox --name Search` fails. Use the ref from `snapshot -i`.

Feature recipes live in [`features/README.md`](features/README.md). Read the index, then the matching feature file.

## Evidence

```bash
$V proof <feature>/<step>       # e.g. proof chart/aapl-daily
```

This writes `<step>.png`, `<step>.aria.txt` (full accessibility tree) and `<step>.console.txt` (URL, console, page errors) under `.tmp/verify-stock/evidence/<run id>/<feature>/`. `down` copies the backend/Vite logs there too. The directory survives cleanup and is gitignored.

Proof standards:

- Drive the real user path: clicks and typing in the UI. Don't call setters, edit localStorage, or POST to `/api` to fake a UI action.
- Capture the action and the resulting state. Take a `proof` before and after, and record the feature ID and entry point used.
- Verify side effects with a second, read-only view. For a paper order, `$V ab storage local stockai-paper-account-v1` plus the Account Overview row. For a watchlist entry, `stockai-watchlist`. For analysis calls, the matching `POST /...` line in the backend log.
- Real data, not demo. If the API fails, the app silently falls back to generated NVDA mock data and shows a `DEMO` badge beside the symbol. A proof showing `DEMO` is a failure, not a pass.
- `console.txt` must have no page errors that the change could have caused.
- Yahoo-backed numbers (prices, matches, AI signal) change daily. Assert on structure and consistency (symbol shown, `N matched`, metrics present), never on yesterday's values.
- Never prove trading through Live Mode. Paper Orders are the only order path this skill exercises.

## Cleanup

```bash
$V down
```

`down` closes this run's browser session, sends SIGTERM to the process groups `up` recorded (SIGKILL after 10 s), warns if a port is still held, copies logs into the evidence dir, and deletes the run dir. It never kills by name and never touches the user's dev servers on 3001/8000/5173. Run it after every attempt, including failed ones. Evidence stays at `.tmp/verify-stock/evidence/<run id>/`.

## Helpers

`bin/verify-stock` (executable). Subcommands: `up`, `doctor [--network]`, `ab <agent-browser args>`, `open [path]`, `chart-ready [SYM]`, `proof <name>`, `api <path>`, `env` (prints the run's `VERIFY_*` exports), `down`. Run it with no arguments for usage. Requires `node`, `npm install` in `frontend/` and `backend/`, Python 3 with `analysis/requirements.txt` (repo `.venv` preferred, else `python`), `ss`, `curl`, agent-browser 0.27+, and network egress to Yahoo Finance.
