# Stock Analysis Platform

A local full-stack stock research and trading workspace with interactive charts, technical screening, backtesting, AI-assisted signals, and Interactive Brokers integration.

## Features

- Candlestick and volume charts with 10/20/50/150/200-day moving averages
- A persistent `Price Pattern` indicator for double-bottom and double-top overlays
- Persistent per-symbol trend lines, horizontal lines, rays, rectangles, and price-range drawings
- Automatic swing zones, backtest trade markers, and IB position/order lines
- Finnhub symbol search and a browser-local watchlist with live price polling
- Configurable technical screener and strategy backtesting
- Random Forest trade signals with per-symbol model caching
- AI chat over the currently loaded chart data (OpenAI-compatible providers)
- IB portfolio, limit/bracket order placement, modification, and cancellation
- Browser-local Paper Account fallback when IB Gateway/TWS is disconnected
- English and Traditional Chinese interface

## Stack

- Frontend: React 19, Vite 7, lightweight-charts 5, Vitest
- Backend: Express 5, Node's test runner, IB API
- Analysis: Python, FastAPI, yfinance, pandas, scikit-learn

## Repository layout

```text
stock_analysis_platform/
|-- frontend/
|   |-- component/          # React components and chart helpers
|   `-- src/                # App shell, i18n, hooks, and global styles
|-- backend/
|   |-- server.js           # REST API, IB bridge, and Python service manager
|   `-- test/               # Backend tests
`-- analysis/
    |-- stock_data.py       # Market data, ML, backtesting, and FastAPI service
    `-- requirements.txt
```

Components live in `frontend/component/`, not `frontend/src/component/`.

## Development setup

Prerequisites: Node.js 22.12+, npm, Python 3.11+, and optionally IB Gateway or TWS.

```bash
# Install dependencies
cd frontend && npm install
cd ../backend && npm install
cd ../analysis && pip install -r requirements.txt
```

Create `backend/.env`:

```env
IB_HOST=localhost
IB_PORT=4001
IB_CLIENT_ID=1
IB_PORTFOLIO_SYNC_TIMEOUT_MS=30000
IB_ORDER_ID_WAIT_TIMEOUT_MS=15000
IB_OPEN_ORDERS_SYNC_TIMEOUT_MS=15000
FINNHUB_KEY=your_finnhub_api_key
PYTHON_SERVICE_URL=http://127.0.0.1:8000
OPENAI_BASE_URL=https://api.example.com/v1
OPENAI_API_KEY=your_api_key_here
OPENAI_MODEL=your-model-id
```

`FINNHUB_KEY` is optional; symbol search returns no results without it. `PYTHON_SERVICE_URL` defaults to the value shown above.

AI chat needs `OPENAI_BASE_URL`, `OPENAI_API_KEY`, and `OPENAI_MODEL`. Point `OPENAI_BASE_URL` at any OpenAI-compatible provider that exposes `/models` and `/chat/completions` (OpenAI, OpenCode Zen, local gateways, etc.). Without these vars, chat returns `503`. The base URL and API key (the AI chat connection) can also be changed from **Settings** in the browser or desktop app; saving writes them to the backend's `.env` and new chat requests use them immediately. Only the local app may read or change them: requests must come from a loopback client with a loopback `Host` and, if present, a loopback `Origin`.

Start both dev servers in one terminal from the repository root.

On Linux, run the Bash launcher, which uses `setsid` from util-linux:

```bash
./scripts/run-project.sh
```

On Windows, run in PowerShell:

```powershell
.\scripts\run-project.ps1
```

Open [http://localhost:5173](http://localhost:5173). Both services share the
terminal output. Press `Ctrl+C` to stop both. If either service exits, the
launcher stops the other service too.

Alternatively, run the frontend and backend in separate terminals:

```bash
npm --prefix frontend run dev  # http://localhost:5173
npm --prefix backend run dev   # http://localhost:3001
```

The backend starts the FastAPI analysis service on port 8000 when needed.

If those ports are taken, override them: `BACKEND_PORT=3101` moves Express,
`PYTHON_SERVICE_URL=http://127.0.0.1:8101` moves the FastAPI service the backend
starts and calls, and `VITE_API_PROXY_TARGET=http://127.0.0.1:3101` points the
Vite `/api` proxy at the moved backend (start Vite with `-- --port <n>` to move
the UI too).

## API

| Method | Endpoint | Purpose |
| --- | --- | --- |
| `GET` | `/api/symbols?q=<term>` | Search Finnhub symbols |
| `GET` | `/api/stock/:symbol` | Fetch OHLCV, indicators, and an optional prediction |
| `GET` | `/api/price/:symbol` | Fetch a lightweight current-price snapshot |
| `GET` | `/api/fundamentals/:symbol` | Fetch company fundamentals |
| `GET` | `/api/chat/models` | List available chat models from the configured provider |
| `POST` | `/api/chat` | Ask about the loaded symbol using supplied OHLCV/MA context |
| `GET` | `/api/settings/ai-connection` | Read the AI chat base URL and whether an API key is configured (local app only) |
| `PUT` | `/api/settings/ai-connection` | Save `OPENAI_BASE_URL` / `OPENAI_API_KEY` and apply them without restarting (local app only; blank key keeps the saved key) |
| `GET` | `/api/model/status/:symbol` | Inspect the cached model status |
| `POST` | `/api/model/retrain/:symbol` | Retrain a symbol model |
| `POST` | `/api/backtest` | Run a strategy backtest |
| `GET` | `/api/ib/status` | Check the IB connection |
| `GET` | `/api/portfolio` | Fetch IB positions |
| `GET` | `/api/orders/pending` | Fetch open IB orders |
| `POST` | `/api/orders` | Place a limit or bracket order |
| `PATCH` | `/api/orders/:orderRef` | Modify an open order |
| `POST` | `/api/orders/:orderRef/cancel` | Cancel an open order |

Stock requests accept `date_range`, `interval`, and `auto_predict` query parameters. `chart_only=true` returns compact columnar candles (`t`, `o`, `h`, `l`, `c`, `v`) without indicators; the chart computes moving averages and resamples weekly and monthly candles itself. Daily candles are kept in a SQLite store shared by charts, AI prediction, and Screener (about 1,000 symbols or 250 MB, least recently used evicted) and refreshed incrementally after five minutes; the browser keeps up to 200 symbols in IndexedDB. Symbol-search and prediction responses use a five-minute in-memory cache.

## Tests

```bash
cd frontend
npm test
npm run lint
npm run build

cd ../backend
npm test

cd ../analysis
python -m unittest discover -p "test_*.py"

cd ../electron
npm test
```

## Windows desktop app (Electron)

The repository ships an optional Electron shell in `electron/` that bundles the
React frontend, the Express backend, and the Python analysis service into a
single Windows installer. End users do not need Node.js or Python installed:
the Electron binary runs Express via `ELECTRON_RUN_AS_NODE`, and PyInstaller
provides a standalone `analysis-service.exe`.

```bash
cd electron
npm install                 # one-time: electron + electron-builder
npm run dist                # one command: builds the Windows NSIS installer
```

The installer is written to `electron/dist/`. It packages:

- `frontend/dist` — built by Vite, then served by Express on `http://127.0.0.1:3001/` (same origin as `/api`).
- `backend/` — only the runtime source (`server.js`, `chatSafety.js`, `package.json`) plus production deps installed with `npm ci --omit=dev`; Express runs via the Electron binary in Node mode and starts/stops the analysis service with the app.
- `analysis/stock_data.py` — bundled with PyInstaller as `analysis-service.exe`; Express spawns it via `PYTHON_SERVICE_EXE`.

Run the app unpackaged during development:

```bash
cd electron
npm start                   # loads the built frontend (run `npm run build` in frontend/ first)
```

Notes:

- Open **Settings** in the desktop top bar to configure IB Gateway/TWS, Finnhub, and the OpenAI-compatible provider. Values are saved to `%APPDATA%\Stock Analysis Platform\.env`. The AI chat connection applies immediately; other settings take effect after restarting the app.
- API keys are write-only in the Settings panel: saved values are never returned to the renderer. Leaving a key blank preserves it. The installer never bundles local secrets or model artifacts.
- Settings in development continue to come from `backend/.env`; the general settings API is disabled outside the loopback-only desktop mode, while the AI chat connection is editable from Settings in the browser too.
- Model cache and backtests work the same in the packaged app: models are stored under `<userData>\model_cache` and candles under `<userData>\ohlcv_cache`.
- In desktop mode the backend binds `127.0.0.1` and disables permissive CORS; the browser-based web workflow keeps its original `0.0.0.0`/CORS behavior.
- `npm run dist` installs PyInstaller and `electron/` dependencies automatically on first run.

## Important notes

- The API has no authentication and is intended for local development.
- Live Mode orders reach the configured IB account. When IB Gateway/TWS is disconnected, the app forces Paper Mode and keeps its simulated cash account in browser `localStorage`; paper orders are never synchronized to IB.
- Set `IB_CLIENT_ID=0` if the app must bind and display manually created TWS/IBKR open orders.
- ML labels use a 22-trading-day forward return above 5%. Bars without a known forward return are excluded from training, and a 22-bar gap separates training and evaluation data. Models are cached per symbol for four hours under `analysis/model_cache/`; cache writes are atomic and older cache formats are ignored. Daily candles are cached in `analysis/cache/` (override with `OHLCV_CACHE_DIR`).
- AI chat uses only the chart payload already loaded in the UI (OHLCV, MAs, fundamentals, RF prediction). It does not fetch live news or place trades, and responses are informational only.
- Python service output must remain valid JSON on stdout; write diagnostics to stderr.

## Data sources

- Yahoo Finance through `yfinance` for market data
- Finnhub for symbol search
- OpenAI-compatible chat providers for AI chat
- Interactive Brokers for portfolios and order execution
