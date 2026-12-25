"""Persistent daily OHLCV history, shared by charts, AI prediction and Screener.

`OhlcvStore.load(symbol, since)` is the whole interface. Behind it: SQLite
persistence with LRU eviction, First paint / Backfill downloads, Incremental
sync, Corporate-action invalidation and one-fetch-at-a-time per symbol.
"""
import itertools
import os
import sqlite3
import sys
import threading
import time
import warnings
import weakref
from datetime import datetime, timezone
from typing import NamedTuple, Optional
from zoneinfo import ZoneInfo

import numpy as np
import pandas as pd
import yfinance as yf
from yfinance.exceptions import YFPricesMissingError, YFTickerMissingError

COLUMNS = ['Open', 'High', 'Low', 'Close', 'Volume']
FRESH_SECONDS = 5 * 60
FIRST_PAINT_YEARS = 2
WARMUP_BARS = 200
# 200 trading days span about 290 calendar days; leave room for holidays.
WARMUP_CALENDAR_DAYS = 300
OVERLAP_BARS = 5
DRIFT_TOLERANCE = 1e-4
# Two years plus warm-up, rounded up to a range Yahoo resolves by itself.
FIRST_PAINT_PERIOD = '3y'
HISTORY_FLOOR = '1900-01-01'
# Yahoo's listing date can precede its first candle (by 20 days for ^GSPC).
LISTING_SLACK = pd.Timedelta(days=30)
# Closing auctions and late reports still move a close after the bell.
CLOSE_SETTLES_AFTER = 60 * 60
SCHEMA_VERSION = 2

# raise_errors is the per-call way to tell an outage from an empty window;
# its replacement is a process-wide switch that would change other callers.
warnings.filterwarnings('ignore', message="'raise_errors' deprecated")


class NoDataError(Exception):
    """The provider has no candles for the symbol."""


class DailyHistory(NamedTuple):
    bars: pd.DataFrame  # COLUMNS, indexed by naive session date, ascending
    complete: bool      # bars reach back to the listing date
    revision: str       # changes whenever already-served prices may have changed
    stale: bool         # the provider could not be reached for the latest bars
    synced_at: float    # when the latest bars were fetched, in epoch seconds
    timings: dict       # phase -> milliseconds, and the number of provider `requests`


class _Entry(NamedTuple):
    bars: pd.DataFrame
    covered_from: Optional[str]  # None once Full history is stored
    revision: str
    synced_at: float
    last_action: str
    first_trade: str
    timezone: str     # the exchange's, or '' when unknown
    settled_to: str   # last session whose close was final when it was fetched
    unsettled: str = ''  # comma-separated ISO dates of provisional bars omitted from a refresh

    def covers(self, since):
        return self.covered_from is None or (since is not None and since >= pd.Timestamp(self.covered_from))

    def settled(self, closes):
        mask = closes.index <= pd.Timestamp(self.settled_to)
        if self.unsettled:
            mask = mask & ~closes.index.isin(pd.DatetimeIndex(self.unsettled.split(',')))
        return closes[mask]


class _Download(NamedTuple):
    bars: pd.DataFrame
    last_action: str  # latest split/dividend date in the window, or ''
    first_trade: str  # listing date, or '' when unknown
    timezone: str = ''  # the exchange's, or '' when unknown
    session_end: Optional[float] = None  # of the latest regular session, in epoch seconds

    def settled_to(self, now):
        """The last session whose close is final, judged by the exchange's own day."""
        last = self.bars.index[-1]
        if self.timezone:
            zone = ZoneInfo(self.timezone)
            today = _date(now, zone)
            closed = (self.session_end is not None and _date(self.session_end, zone) == today
                      and now >= self.session_end + CLOSE_SETTLES_AFTER)
            if last < today or (last == today and closed):
                return _iso(last)
        return _iso(last - pd.Timedelta(days=1))


class _Flight:
    """Serialises provider access for one symbol and remembers its last failure."""

    def __init__(self):
        self.lock = threading.Lock()
        self.failure = None
        self.failed_at = float('-inf')


_request_numbers = itertools.count()


def fetch_bars(symbol, interval='1d', timezone='', **window):
    """Download candles. An empty result means a listed symbol has none in the
    window. Raises NoDataError for an unknown symbol and anything else for an outage.

    Without the exchange's `timezone`, a window of dates may cost a second request.
    """
    ticker = yf.Ticker(symbol)
    # yfinance sends a request of its own to look an unseen symbol's timezone up.
    # Only start and end dates depend on it.
    if timezone or 'period' in window:
        ticker._tz = timezone or 'UTC'
    # yfinance answers a repeated historical window from memory, even if the first
    # answer was truncated or an HTTP error. The timeout is part of its cache key.
    timeout = 10 + next(_request_numbers) * 1e-6
    try:
        frame = ticker.history(interval=interval, raise_errors=True, timeout=timeout, **window)
    except YFTickerMissingError as error:
        frame = _empty_or_raise(symbol, ticker, error)
    if frame.empty:
        return _Download(pd.DataFrame(columns=COLUMNS, index=pd.DatetimeIndex([]), dtype=float), '', '')

    index = pd.DatetimeIndex(frame.index)
    exchange = str(index.tz) if index.tz is not None else ''
    frame.index = (index.tz_localize(None) if index.tz is not None else index).normalize()
    actions = pd.Series(False, index=frame.index)
    for column in ('Dividends', 'Stock Splits'):
        if column in frame:
            actions |= frame[column].fillna(0) != 0
    last_action = actions.index[actions].max()

    # yfinance often emits a NaN last bar.
    bars = frame[COLUMNS].dropna(subset=['Open', 'High', 'Low', 'Close']).astype(float)
    bars['Volume'] = bars['Volume'].fillna(0)
    bars = bars[~bars.index.duplicated(keep='last')].sort_index()

    # The public history_metadata property would send a second request. Should
    # this attribute ever move, the listing date is just unknown, which costs one
    # empty backfill request for recent IPOs, and today's close is never final.
    metadata = _metadata(ticker)
    listed = metadata.get('firstTradeDate')
    try:
        session_end = float(metadata['currentTradingPeriod']['regular']['end'])
    except (KeyError, TypeError, ValueError):
        session_end = None
    return _Download(
        bars,
        '' if pd.isna(last_action) else _iso(last_action),
        _iso(pd.Timestamp(listed, unit='s')) if isinstance(listed, (int, float)) else '',
        exchange,
        session_end,
    )


def _metadata(ticker):
    metadata = getattr(getattr(ticker, '_price_history', None), '_history_metadata', None)
    return metadata if isinstance(metadata, dict) else {}


def _empty_or_raise(symbol, ticker, error):
    """yfinance raises one error type for empty windows, unknown symbols and
    HTTP failures; only what Yahoo itself said tells them apart."""
    reason = str(error)
    if isinstance(error, YFPricesMissingError) and 'status_code' not in reason and (
            "Data doesn't exist for" in reason or _metadata(ticker)):
        return pd.DataFrame()
    if 'no timezone found' in reason or 'No data found' in reason:
        raise NoDataError(f'No data found for symbol: {symbol}') from error
    raise ConnectionError(f'Market data for {symbol} is unavailable: {reason}') from error


class OhlcvStore:
    def __init__(self, path, max_symbols=1000, max_bytes=250 * 1024 * 1024, clock=time.time):
        self._max_symbols = max_symbols
        self._max_bytes = max_bytes
        self._clock = clock
        self._db_lock = threading.Lock()
        self._flights = weakref.WeakValueDictionary()
        self._flights_lock = threading.Lock()
        self._db = _open(path)

    def close(self):
        with self._db_lock:
            self._db.close()

    def first_paint_start(self):
        return self._today() - pd.DateOffset(years=FIRST_PAINT_YEARS)

    def load(self, symbol, since=None):
        """Return daily candles reaching back to at least `since` (None: Full history).

        May return more than asked for. Raises NoDataError for a symbol without
        candles, or the provider's error when nothing usable is stored.
        """
        symbol = symbol.upper()
        since = None if since is None else pd.Timestamp(since)
        timings = {'cache': 0.0, 'fetch': 0.0, 'requests': 0}
        asked_at = time.monotonic()

        entry = self._read(symbol, timings)
        if self._ready(entry, since):
            return self._result(entry, timings)

        flight = self._flight(symbol)
        with flight.lock:
            # Whoever held the lock may have done this caller's work, or failed at it.
            entry = self._read(symbol, timings)
            if self._ready(entry, since):
                return self._result(entry, timings)
            try:
                if flight.failed_at >= asked_at:
                    raise flight.failure
                return self._result(self._synchronize(symbol, entry, since, timings), timings)
            except Exception as error:
                if flight.failed_at < asked_at:
                    flight.failure, flight.failed_at = error, time.monotonic()
                # Re-read: a corporate action may have discarded the old entry.
                entry = self._read(symbol, timings)
                if entry is None or not entry.covers(since):
                    raise
                print(f'Serving stale history for {symbol}: {error}', file=sys.stderr)
                return self._result(entry, timings, stale=True)

    # ── Synchronisation ──────────────────────────────────────────────────────

    def _synchronize(self, symbol, entry, since, timings):
        if entry is None:
            return self._download(symbol, since, timings)
        if not self._is_fresh(entry):
            entry = self._sync_recent(symbol, entry, timings)
        if not entry.covers(since):
            entry = self._backfill(symbol, entry, timings)
        return entry

    def _download(self, symbol, since, timings):
        """Start the symbol over from the provider under a new revision."""
        start = self.first_paint_start() - pd.Timedelta(days=WARMUP_CALENDAR_DAYS)
        recent_only = since is not None and since >= start
        got = self._fetch(symbol, timings, period=FIRST_PAINT_PERIOD if recent_only else 'max')
        if got.bars.empty:
            raise NoDataError(f'No data found for symbol: {symbol}')
        first = got.bars.index[0]
        if recent_only:
            listed_in_window = bool(got.first_trade) and _iso(first) <= got.first_trade
            covered_from = None if listed_in_window else _iso(start)
        else:
            covered_from = None if _reaches_listing(first, got.first_trade) else _iso(first)
        entry = self._write(symbol, _Entry(
            bars=got.bars,
            covered_from=covered_from,
            revision=format(time.time_ns(), 'x'),
            synced_at=self._clock(),
            last_action=got.last_action,
            first_trade=got.first_trade,
            timezone=got.timezone,
            settled_to=got.settled_to(self._clock()),
        ), timings)
        if not entry.covers(since):
            raise ConnectionError(f'Older history for {symbol} is temporarily unavailable')
        return entry

    def _sync_recent(self, symbol, entry, timings):
        """Incremental sync, or a full re-sync when a corporate action shows."""
        overlap = entry.bars['Close'].iloc[-OVERLAP_BARS:]
        got = self._fetch(symbol, timings, timezone=entry.timezone, start=_iso(overlap.index[0]))
        if got.bars.empty:
            raise ConnectionError(f'No recent candles returned for {symbol}')

        # An unfinished close is allowed to move; a final one is not.
        if got.last_action > entry.last_action or _drifted(symbol, entry.settled(overlap), got.bars):
            return self._start_over(symbol, timings)
        bars = _merge(entry.bars, got.bars)
        settled_to = got.settled_to(self._clock())
        # Track unfinished candles omitted from the refresh individually so they
        # stay provisional without pinning settled_to behind newer settled bars.
        prior_unsettled = set(entry.unsettled.split(',')) if entry.unsettled else set()
        settled_cutoff = pd.Timestamp(settled_to)
        prior_cutoff = pd.Timestamp(entry.settled_to)
        still_unsettled = sorted(
            _iso(day) for day in bars.index
            if (day > prior_cutoff or _iso(day) in prior_unsettled)
            and day not in got.bars.index
            and day <= settled_cutoff
        )
        return self._write(symbol, entry._replace(
            bars=bars, synced_at=self._clock(), timezone=got.timezone or entry.timezone,
            settled_to=settled_to, unsettled=','.join(still_unsettled)), timings)

    def _backfill(self, symbol, entry, timings):
        """Fetch everything older than the stored bars in one request.

        The request reaches into the stored bars: their prices show whether both
        parts are adjusted alike, and an answer without them is a failed one.
        """
        overlap = entry.bars['Close'].iloc[:OVERLAP_BARS]
        got = self._fetch(
            symbol, timings, timezone=entry.timezone, start=HISTORY_FLOOR,
            end=_iso(overlap.index[-1] + pd.Timedelta(days=1)))
        if got.bars.empty:
            raise ConnectionError(f'Older history for {symbol} is temporarily unavailable')
        if _drifted(symbol, entry.settled(overlap), got.bars):
            return self._start_over(symbol, timings)
        bars = _merge(got.bars, entry.bars)
        if not _reaches_listing(bars.index[0], got.first_trade or entry.first_trade):
            raise ConnectionError(f'Older history for {symbol} is temporarily incomplete')
        return self._write(symbol, entry._replace(bars=bars, covered_from=None), timings)

    def _start_over(self, symbol, timings):
        """Corporate-action invalidation: stored prices are on an outdated basis."""
        print(f'Corporate action on {symbol}: re-syncing full history', file=sys.stderr)
        with self._db_lock, self._db:
            self._db.execute('DELETE FROM history WHERE symbol = ?', (symbol,))
        return self._download(symbol, None, timings)

    def _fetch(self, symbol, timings, **window):
        started = time.perf_counter()
        timings['requests'] += 1
        try:
            return fetch_bars(symbol, **window)
        finally:
            timings['fetch'] += (time.perf_counter() - started) * 1000

    def _flight(self, symbol):
        with self._flights_lock:
            flight = self._flights.get(symbol)
            if flight is None:
                flight = self._flights[symbol] = _Flight()
            return flight

    def _today(self):
        return _date(self._clock(), timezone.utc)

    def _is_fresh(self, entry):
        return entry is not None and 0 <= self._clock() - entry.synced_at < FRESH_SECONDS

    def _ready(self, entry, since):
        return self._is_fresh(entry) and entry.covers(since)

    @staticmethod
    def _result(entry, timings, stale=False):
        return DailyHistory(entry.bars, entry.covered_from is None, entry.revision, stale, entry.synced_at, timings)

    # ── Persistence ──────────────────────────────────────────────────────────

    def _read(self, symbol, timings):
        started = time.perf_counter()
        try:
            with self._db_lock, self._db:
                row = self._db.execute(
                    'SELECT bars, covered_from, revision, synced_at, last_action, first_trade,'
                    ' timezone, settled_to, unsettled FROM history WHERE symbol = ?', (symbol,)).fetchone()
                if row is None:
                    return None
                self._db.execute('UPDATE history SET accessed_at = ? WHERE symbol = ?', (self._clock(), symbol))
            return _Entry(_unpack(row[0]), *row[1:])
        except sqlite3.Error as error:
            print(f'OHLCV cache read failed: {error}', file=sys.stderr)
            return None
        finally:
            timings['cache'] += (time.perf_counter() - started) * 1000

    def _write(self, symbol, entry, timings):
        started = time.perf_counter()
        try:
            blob = _pack(entry.bars)
            now = self._clock()
            with self._db_lock, self._db:
                self._db.execute(
                    'INSERT OR REPLACE INTO history (symbol, bars, size, covered_from, revision, synced_at,'
                    ' last_action, first_trade, timezone, settled_to, unsettled, accessed_at)'
                    ' VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
                    (symbol, blob, len(blob), entry.covered_from, entry.revision, entry.synced_at,
                     entry.last_action, entry.first_trade, entry.timezone, entry.settled_to,
                     entry.unsettled, now))
                self._evict(symbol)
        except sqlite3.Error as error:
            print(f'OHLCV cache write failed: {error}', file=sys.stderr)
        finally:
            timings['cache'] += (time.perf_counter() - started) * 1000
        return entry

    def _evict(self, keep):
        count, size = self._db.execute('SELECT COUNT(*), SUM(size) FROM history').fetchone()
        if count <= self._max_symbols and size <= self._max_bytes:
            return
        for symbol, bytes_used in self._db.execute(
                'SELECT symbol, size FROM history WHERE symbol != ? ORDER BY accessed_at', (keep,)).fetchall():
            if count <= self._max_symbols and size <= self._max_bytes:
                break
            self._db.execute('DELETE FROM history WHERE symbol = ?', (symbol,))
            count, size = count - 1, size - bytes_used


def _open(path):
    try:
        os.makedirs(os.path.dirname(path) or '.', exist_ok=True)
        try:
            return _connect(path)
        except sqlite3.OperationalError:
            raise  # locked or unwritable: the file itself is fine
        except sqlite3.DatabaseError as error:
            print(f'Replacing unreadable OHLCV cache: {error}', file=sys.stderr)
            for suffix in ('', '-wal', '-shm'):
                if os.path.exists(path + suffix):
                    os.remove(path + suffix)
            return _connect(path)
    except (OSError, sqlite3.Error) as error:
        print(f'OHLCV cache unavailable, keeping it in memory: {error}', file=sys.stderr)
        return _connect(':memory:')


def _connect(path):
    db = sqlite3.connect(path, timeout=5, check_same_thread=False)
    try:
        db.execute('PRAGMA journal_mode = WAL')
        db.execute('PRAGMA synchronous = NORMAL')
        db.execute('BEGIN IMMEDIATE')
        if db.execute('PRAGMA user_version').fetchone()[0] != SCHEMA_VERSION:
            # Only a cache: download again rather than migrate.
            db.execute('DROP TABLE IF EXISTS history')
            db.execute(f'PRAGMA user_version = {SCHEMA_VERSION}')
        # One blob per symbol: a chart always needs a contiguous run of bars, and
        # reading 16,000 rows one by one costs more than the whole latency budget.
        db.execute(
            'CREATE TABLE IF NOT EXISTS history ('
            ' symbol TEXT PRIMARY KEY, bars BLOB NOT NULL, size INTEGER NOT NULL, covered_from TEXT,'
            ' revision TEXT NOT NULL, synced_at REAL NOT NULL, last_action TEXT NOT NULL,'
            ' first_trade TEXT NOT NULL, timezone TEXT NOT NULL, settled_to TEXT NOT NULL,'
            ' unsettled TEXT NOT NULL DEFAULT \'\', accessed_at REAL NOT NULL)')
        db.execute('CREATE INDEX IF NOT EXISTS history_accessed ON history (accessed_at)')
        db.commit()
        return db
    except sqlite3.Error:
        db.close()
        raise


def _pack(bars):
    days = bars.index.to_numpy().astype('datetime64[D]').astype('<f8')
    return np.vstack([days, bars[COLUMNS].to_numpy(dtype='<f8').T]).tobytes()


def _unpack(blob):
    days, *values = np.frombuffer(blob, dtype='<f8').reshape(len(COLUMNS) + 1, -1)
    index = pd.DatetimeIndex(days.astype('<i8').astype('datetime64[D]').astype('datetime64[s]'))
    return pd.DataFrame(dict(zip(COLUMNS, values)), index=index)


def _iso(timestamp):
    return timestamp.strftime('%Y-%m-%d')


def _date(epoch_seconds, zone):
    return pd.Timestamp(datetime.fromtimestamp(epoch_seconds, zone).date())


def _reaches_listing(first, listed):
    """Whether history from `first` on is all there is, not a truncated answer."""
    return not listed or first <= pd.Timestamp(listed) + LISTING_SLACK


def _drifted(symbol, settled, bars):
    """Whether already final closes come back changed. An answer without any of
    them proves nothing, so it is refused rather than held against stored bars."""
    if settled.empty:
        return False
    ratio = (bars['Close'].reindex(settled.index) / settled).dropna()
    if ratio.empty:
        raise ConnectionError(f'Incomplete candles returned for {symbol}')
    return bool(((ratio - 1).abs() > DRIFT_TOLERANCE).any())


def _merge(older, newer):
    """All sessions of both; `newer` wins where they share one."""
    bars = pd.concat([older, newer])
    return bars[~bars.index.duplicated(keep='last')].sort_index()
