"""Chart-loading behaviour of the analysis service, driven through its
endpoints with only yfinance replaced."""
import contextlib
import io
import json
import os
import sqlite3
import sys
import tempfile
import threading
import unittest
from datetime import datetime, timezone
from types import SimpleNamespace
from unittest.mock import patch

import numpy as np
import pandas as pd
from yfinance.exceptions import YFPricesMissingError, YFTzMissingError

import stock_data
from ohlcv_store import OhlcvStore

NOW = datetime(2026, 8, 12, 15, tzinfo=timezone.utc)


def empty_window(symbol='TEST'):
    """What yfinance raises when a listed symbol has no candles in the window."""
    return YFPricesMissingError(
        symbol, ' (1d 1900-01-01 -> 2001-01-01) (Yahoo error = "Data doesn\'t exist for startDate = -1, endDate = 1")')


def server_error(symbol='TEST'):
    """What yfinance raises for the same window when Yahoo answers HTTP 500."""
    return YFPricesMissingError(symbol, ' (1d 1900-01-01 -> 2001-01-01) (Yahoo status_code = 500)')


class FakeMarket:
    """Stands in for yfinance.Ticker: one listed instrument plus a request log."""

    def __init__(self, listed='2005-01-03', until='2026-08-12'):
        index = pd.date_range(listed, until, freq='B', tz='America/New_York')
        price = np.linspace(50, 150, len(index))
        self.frame = pd.DataFrame({
            'Open': price, 'High': price + 2, 'Low': price - 2, 'Close': price + 1,
            'Volume': np.arange(len(index)) + 1000,
            'Dividends': 0.0, 'Stock Splits': 0.0,
        }, index=index)
        self.requests = []
        self.failure = None
        self.gate = None
        self.first_trade_known = True
        self.listed = None  # listing date in the metadata, when it is not the first candle's
        self.truncate = None  # drop candles before this date, as a partial response would
        self.timezone_lookups = 0
        self.replayed = {}

    def __call__(self, symbol):
        market = self

        class Ticker:
            info = {'marketCap': 123}
            _price_history = None
            _tz = None

            @property
            def history_metadata(self):
                # The real property fetches intraday candles for trading hours.
                market.requests.append({'period': '5d', 'interval': '1h'})
                return {}

            def history(self, timeout=10, **kwargs):
                if self._tz is None:
                    market.timezone_lookups += 1  # yfinance sends a 1d request to find out
                    self._tz = str(market.frame.index.tz)
                request = {k: kwargs[k] for k in ('period', 'start', 'end') if kwargs.get(k)}
                if 'end' not in request:
                    return self.respond(request)
                # yfinance answers a repeated historical window, HTTP errors
                # included, from an lru_cache keyed on URL, params and timeout.
                key = (*request.values(), timeout)
                if key not in market.replayed:
                    try:
                        market.replayed[key] = self.respond(request)
                    except YFPricesMissingError as error:
                        market.replayed[key] = error
                if isinstance(market.replayed[key], Exception):
                    raise market.replayed[key]
                return market.replayed[key].copy()

            def respond(self, request):
                market.requests.append(request)
                if market.gate:
                    market.gate.wait(5)
                if market.failure:
                    raise market.failure
                frame = market.frame
                if request.get('period') == '3y':
                    frame = frame[frame.index >= frame.index[-1] - pd.DateOffset(years=3)]
                if market.truncate:
                    frame = frame[frame.index >= pd.Timestamp(market.truncate, tz=frame.index.tz)]
                if request.get('start'):
                    frame = frame[frame.index >= pd.Timestamp(request['start'], tz=frame.index.tz)]
                if request.get('end'):
                    frame = frame[frame.index < pd.Timestamp(request['end'], tz=frame.index.tz)]
                if frame.empty:
                    raise empty_window(symbol)
                if market.first_trade_known:
                    self._price_history = SimpleNamespace(_history_metadata={
                        'firstTradeDate': int(pd.Timestamp(
                            market.listed or market.frame.index[0]).timestamp()) + 9 * 3600 + 1800,
                        'currentTradingPeriod': {'regular': {
                            'end': int((market.frame.index[-1] + pd.Timedelta(hours=16)).timestamp())}},
                    })
                return frame.copy()

        return Ticker()

    def split(self, on, ratio=2.0):
        before = self.frame.index < pd.Timestamp(on, tz=self.frame.index.tz)
        self.frame.loc[before, ['Open', 'High', 'Low', 'Close']] /= ratio
        self.frame.loc[pd.Timestamp(on, tz=self.frame.index.tz), 'Stock Splits'] = ratio


class ServiceTest(unittest.TestCase):
    max_symbols = 1000
    max_bytes = 250 * 1024 * 1024

    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.path = os.path.join(directory.name, 'nested', 'ohlcv.sqlite3')
        self.now = NOW.timestamp()
        self.market = FakeMarket()
        self.restart()
        for patcher in (
            patch.object(stock_data.yf, 'Ticker', lambda symbol: self.market(symbol)),
            patch.object(sys, 'stderr', io.StringIO()),
        ):
            patcher.start()
            self.addCleanup(patcher.stop)

    def restart(self):
        """A fresh process: same file, no in-memory state."""
        store = OhlcvStore(
            self.path, max_symbols=self.max_symbols, max_bytes=self.max_bytes, clock=lambda: self.now)
        self.addCleanup(store.close)
        patcher = patch.object(stock_data, '_ohlcv_store', store)
        patcher.start()
        self.addCleanup(patcher.stop)
        return store

    def post(self, path, **fields):
        endpoint = next(route.endpoint for route in stock_data.app.routes if route.path == path)
        return endpoint(endpoint.__annotations__['req'](symbol=fields.pop('symbol', 'TEST'), **fields))

    def chart(self, **fields):
        response = self.post('/stock_history', chart_only=True, **{'date_range': '2y', **fields})
        self.headers = response.headers
        return json.loads(response.body, parse_constant=self.fail)

    def backfill(self, first_paint, **fields):
        return self.chart(date_range='max', start_date='1900-01-01', end_date=first_paint['t'][0], **fields)

    def assert_ends_at_first_download(self):
        first, older = self.market.requests
        self.assertEqual(first, {'period': '3y'})
        # Five candles of the first download come again, to compare their prices.
        self.assertEqual(older, {'start': '1900-01-01', 'end': '2023-08-19'})

    def full(self, **fields):
        return json.loads(self.post('/stock_history', **fields).body)


class TwoPhaseLoadTest(ServiceTest):
    def test_first_paint_is_two_years_plus_200_warmup_bars_in_columns(self):
        data = self.chart()
        first_visible = data['warmup']
        self.assertEqual(first_visible, 200)
        self.assertEqual(data['t'][first_visible], '2024-08-12')
        self.assertEqual(data['t'][-1], '2026-08-12')
        self.assertFalse(data['complete'])
        self.assertEqual(
            set(data), {'symbol', 'revision', 'synced_at', 'complete', 'stale', 'warmup', 't', 'o', 'h', 'l', 'c', 'v'})
        self.assertTrue(all(len(data[k]) == len(data['t']) for k in 'ohlcv'))
        self.assertEqual((data['h'][-1], data['l'][-1], data['c'][-1]), (152, 148, 151))
        self.assertIsInstance(data['v'][-1], int)
        self.assertEqual(len(self.market.requests), 1)

    def test_backfill_uses_one_request_that_overlaps_the_loaded_candles(self):
        recent = self.chart()
        older = self.backfill(recent)
        self.assertEqual(len(self.market.requests), 2)
        self.assert_ends_at_first_download()
        self.assertEqual(older['t'][0], '2005-01-03')
        self.assertLess(older['t'][-1], recent['t'][0])
        self.assertTrue(older['complete'])
        self.assertEqual(older['revision'], recent['revision'])
        self.assertEqual(len(older['t']) + len(recent['t']), len(self.market.frame))

    def test_recent_ipo_needs_no_backfill_request(self):
        self.market = FakeMarket(listed='2025-03-28')
        data = self.chart()
        self.assertTrue(data['complete'])
        self.assertEqual((data['warmup'], data['t'][0]), (0, '2025-03-28'))
        self.assertEqual(self.backfill(data)['t'], [])
        self.assertEqual(len(self.market.requests), 1)

    def test_ipo_without_a_known_listing_date_ends_after_one_empty_window(self):
        self.market = FakeMarket(listed='2025-03-28')
        self.market.first_trade_known = False
        data = self.chart()
        self.assertFalse(data['complete'])
        for _ in range(2):
            older = self.backfill(data)
            self.assertEqual((older['t'], older['complete']), ([], True))
        self.assertEqual(len(self.market.requests), 2)

    def test_a_listing_inside_the_warmup_window_is_shown_from_its_first_candle(self):
        self.market = FakeMarket(listed='2024-02-01')
        data = self.chart()
        self.assertEqual((data['complete'], data['warmup'], data['t'][0]), (True, 0, '2024-02-01'))
        self.assertEqual(len(self.market.requests), 1)

    def test_a_split_between_the_phases_starts_over_under_a_new_revision(self):
        recent = self.chart()
        self.market.split('2026-08-12')
        older = self.backfill(recent)
        self.assertNotEqual(older['revision'], recent['revision'])
        self.assertEqual(len(self.market.requests), 3)
        recent = self.chart()
        self.assertEqual(older['revision'], recent['revision'])
        np.testing.assert_allclose(older['c'] + self.chart(date_range='max')['c'][len(older['c']):],
                                   self.market.frame['Close'], atol=1e-5)
        self.assertEqual(len(self.market.requests), 3)

    def test_failed_backfill_is_an_error_and_keeps_first_paint_data(self):
        self.market.first_trade_known = False
        recent = self.chart()
        # An empty answer is a failure too: the request overlaps known candles.
        for failure in (ConnectionError('offline'), server_error(), YFTzMissingError('TEST'), empty_window()):
            self.market.failure = failure
            with self.assertRaises(Exception) as raised:
                self.backfill(recent)
            self.assertEqual(raised.exception.status_code, 500)
        self.market.failure = None
        self.assertEqual(self.chart()['t'], recent['t'])
        self.assertTrue(self.backfill(recent)['complete'])

    def test_a_truncated_backfill_keeps_first_paint_data_and_is_retried(self):
        recent = self.chart()
        self.market.truncate = '2015-01-02'
        for _ in range(2):
            with self.assertRaises(Exception):
                self.backfill(recent)
        self.assertFalse(self.chart()['complete'])
        self.market.truncate = None
        self.assertEqual(self.backfill(recent)['t'][0], '2005-01-03')

    def test_a_truncated_full_download_is_not_taken_for_full_history(self):
        self.market.truncate = '2015-01-02'
        with self.assertRaises(Exception):
            self.full()
        self.market.truncate = None
        self.assertEqual(self.full()[0]['Date'], '2005-01-03')

    def test_a_repeated_truncated_backfill_is_never_taken_for_full_history(self):
        recent = self.chart()
        self.market.truncate = '2015-01-02'
        for _ in range(3):
            with self.assertRaises(Exception):
                self.backfill(recent)
            self.now += 301
        self.assertFalse(self.chart()['complete'])
        self.market.truncate = None
        older = self.backfill(recent)
        self.assertEqual((older['t'][0], older['complete']), ('2005-01-03', True))

    def test_a_retried_backfill_reaches_the_provider(self):
        recent = self.chart()
        self.market.failure = server_error()
        with self.assertRaises(Exception):
            self.backfill(recent)
        self.market.failure = None
        self.assertEqual(self.backfill(recent)['t'][0], '2005-01-03')
        self.assertEqual(len(self.market.requests), 3)

    def test_a_listing_date_shortly_before_the_first_candle_is_full_history(self):
        self.market.listed = '2004-12-14'  # 20 days, as for ^GSPC
        self.assertTrue(self.backfill(self.chart())['complete'])

    def test_neither_phase_needs_a_timezone_lookup(self):
        recent = self.chart()
        self.restart()
        self.backfill(recent)
        self.now += 301
        self.chart()
        self.assertEqual((len(self.market.requests), self.market.timezone_lookups), (3, 0))

    def test_unknown_symbol_reports_no_data(self):
        for failure in (YFTzMissingError('NOPE'), YFPricesMissingError(
                'NOPE', ' (period=3y) (Yahoo error = "No data found, symbol may be delisted")')):
            self.market.failure = failure
            with self.assertRaises(Exception) as raised:
                self.chart(symbol='NOPE')
            self.assertIn('No data found for symbol: NOPE', raised.exception.detail)

    def test_an_outage_is_not_reported_as_an_unknown_symbol(self):
        self.market.failure = server_error()
        with self.assertRaises(Exception) as raised:
            self.chart()
        self.assertNotIn('No data found', raised.exception.detail)

    def test_incomplete_nan_bar_is_dropped(self):
        self.market.frame.iloc[-1, :4] = np.nan
        self.market.frame.iloc[-2, 4] = np.nan
        data = self.chart()
        self.assertEqual((data['t'][-1], data['v'][-1]), ('2026-08-11', 0))

    def test_weekly_chart_requests_stay_available(self):
        data = self.chart(interval='1wk', date_range='max')
        self.assertTrue(data['complete'])
        self.assertEqual(self.market.requests, [{'period': 'max'}])

    def test_timings_are_reported(self):
        self.chart()
        for phase in ('cache;dur=', 'fetch;dur=', 'serialize;dur='):
            self.assertIn(phase, self.headers['server-timing'])
        self.assertIn('provider;desc="1"', self.headers['server-timing'])
        self.chart()
        self.assertIn('provider;desc="0"', self.headers['server-timing'])
        self.assertRegex(sys.stderr.getvalue(), r'\[timing\] stock_history symbol=TEST .*fetch=')


class SharedCacheTest(ServiceTest):
    def test_history_survives_a_restart_without_a_request(self):
        recent = self.chart()
        self.backfill(recent)
        self.restart()
        again = self.chart()
        self.assertEqual(again, recent)
        self.assertEqual(self.backfill(again)['t'][0], '2005-01-03')
        self.assertEqual(len(self.market.requests), 2)

    def test_chart_prediction_and_screener_share_one_download(self):
        with patch.object(stock_data, 'train_random_forest_model', return_value={'error': 'skip'}) as train, \
             patch.object(stock_data, '_get_cached_model', return_value=None):
            rows = self.full()
            self.post('/prediction')
            self.assertEqual(self.chart()['t'][-1], rows[-1]['Date'])
        self.assertEqual(self.market.requests, [{'period': 'max'}])
        self.assertEqual(sum('Date' in row for row in train.call_args.args[0]), len(self.market.frame))
        self.assertEqual(rows[-1]['MarketCap'], 123)
        for field in ('52week_low', '52week_high', '200MA', 'Volume_20MA', 'Dollar_Volume'):
            self.assertIsInstance(rows[-1][field], (int, float), field)

    def test_prediction_reuses_first_paint_data(self):
        recent = self.chart()
        with patch.object(stock_data, 'train_random_forest_model', return_value={'error': 'skip'}), \
             patch.object(stock_data, '_get_cached_model', return_value=None):
            self.post('/prediction')
        self.assert_ends_at_first_download()
        self.assertTrue(self.backfill(recent)['complete'])
        self.assertEqual(len(self.market.requests), 2)

    def test_prediction_completes_a_stale_prewarmed_symbol_without_a_new_revision(self):
        self.market.first_trade_known = True
        recent = self.chart()
        self.now += 301
        with patch.object(stock_data, 'train_random_forest_model', return_value={'error': 'skip'}) as train, \
             patch.object(stock_data, '_get_cached_model', return_value=None):
            self.post('/prediction')
        self.assertEqual(train.call_args.args[0][0]['Date'], '2005-01-03')
        self.assertEqual(self.market.requests[1:], [
            {'start': '2026-08-06'}, {'start': '1900-01-01', 'end': '2023-08-19'}])
        self.assertEqual(self.chart()['revision'], recent['revision'])
        self.assertTrue(self.backfill(recent)['complete'])
        self.assertEqual(len(self.market.requests), 3)

    def test_responses_carry_the_time_and_revision_of_the_provider_fetch(self):
        fetched_at = self.now
        self.assertEqual(self.chart()['synced_at'], fetched_at)
        self.now += 200
        data = self.chart()
        self.assertEqual(data['synced_at'], fetched_at)
        self.now += 1000
        self.market.failure = ConnectionError('offline')
        self.assertEqual(self.chart()['synced_at'], fetched_at)
        self.market.failure = None
        headers = self.post('/stock_history').headers
        self.assertEqual(headers['x-history-revision'], data['revision'])
        self.assertEqual(float(headers['x-history-synced-at']), self.now)

    def test_concurrent_requests_for_one_symbol_share_one_fetch(self):
        self.market.gate = threading.Event()
        results = []
        threads = [threading.Thread(target=lambda: results.append(self.chart())) for _ in range(6)]
        for thread in threads:
            thread.start()
        threading.Timer(0.2, self.market.gate.set).start()
        for thread in threads:
            thread.join(10)
        self.assertEqual(len(results), 6)
        self.assertEqual(len(self.market.requests), 1)

    def test_concurrent_requests_share_a_failure_too(self):
        self.market.gate = threading.Event()
        self.market.failure = ConnectionError('offline')
        failures = []

        def load():
            try:
                self.chart()
            except Exception as error:
                failures.append(error)

        threads = [threading.Thread(target=load) for _ in range(4)]
        for thread in threads:
            thread.start()
        threading.Timer(0.3, self.market.gate.set).start()
        for thread in threads:
            thread.join(10)
        self.assertEqual((len(failures), len(self.market.requests)), (4, 1))

    def test_a_corrupt_cache_file_is_replaced(self):
        os.makedirs(os.path.dirname(self.path), exist_ok=True)
        stock_data._ohlcv_store.close()
        for suffix in ('-wal', '-shm'):
            if os.path.exists(self.path + suffix):
                os.remove(self.path + suffix)
        with open(self.path, 'wb') as file:
            file.write(b'not a database' * 500)
        self.restart()
        self.chart()
        self.chart()
        self.assertEqual(len(self.market.requests), 1)

    def test_a_cache_file_of_an_earlier_version_is_replaced(self):
        stock_data._ohlcv_store.close()
        with contextlib.closing(sqlite3.connect(self.path)) as db:
            db.execute('DROP TABLE history')
            db.execute('CREATE TABLE history (symbol TEXT PRIMARY KEY, bars BLOB, accessed_at REAL)')
            db.execute('PRAGMA user_version = 0')
            db.commit()
        self.restart()
        self.chart()
        self.chart()
        self.assertEqual(len(self.market.requests), 1)

    def test_an_unwritable_location_still_serves_charts(self):
        blocker = os.path.join(os.path.dirname(self.path), 'file')
        open(blocker, 'w').close()
        self.path = os.path.join(blocker, 'ohlcv.sqlite3')
        self.restart()
        self.chart()
        self.chart()
        self.assertEqual(len(self.market.requests), 1)


class WarmUpTest(ServiceTest):
    def test_starting_the_service_and_opening_spy_at_once_share_one_download(self):
        self.market.gate = threading.Event()
        charts = []
        threads = [threading.Thread(target=stock_data.warm_up)]
        threads += [threading.Thread(target=lambda: charts.append(self.chart(symbol='SPY'))) for _ in range(2)]
        for thread in threads:
            thread.start()
        threading.Timer(0.2, self.market.gate.set).start()
        for thread in threads:
            thread.join(10)
        self.assertEqual(len(charts), 2)
        self.assertEqual(self.market.requests.count({'period': '3y'}), 1)

    def test_starting_with_a_fresh_cache_still_prepares_the_provider(self):
        self.chart(symbol='SPY')
        stock_data.warm_up()
        self.assertEqual(self.market.requests, [{'period': '3y'}, {'period': '1d'}])

    def test_starting_offline_is_no_error(self):
        self.market.failure = ConnectionError('offline')
        stock_data.warm_up()


class SymbolLruTest(ServiceTest):
    max_symbols = 2

    def test_least_recently_used_symbol_is_evicted(self):
        for symbol in ('AAA', 'BBB', 'AAA', 'CCC'):
            self.now += 1
            self.chart(symbol=symbol)
        self.assertEqual(len(self.market.requests), 3)
        self.chart(symbol='AAA')
        self.assertEqual(len(self.market.requests), 3)
        self.chart(symbol='BBB')
        self.assertEqual(len(self.market.requests), 4)


class SizeLruTest(ServiceTest):
    max_bytes = 100_000  # about three first-paint slices

    def test_total_size_is_bounded(self):
        for index in range(8):
            self.now += 1
            self.chart(symbol=f'S{index}')
        self.chart(symbol='S7')
        self.assertEqual(len(self.market.requests), 8)
        self.chart(symbol='S0')
        self.assertEqual(len(self.market.requests), 9)
        self.assertLess(os.path.getsize(self.path), 400_000)


class IncrementalSyncTest(ServiceTest):
    def setUp(self):
        super().setUp()
        self.live = self.market.frame
        self.now -= 2 * 86400  # Monday, while its session is open
        self.market.frame = self.live[self.live.index < pd.Timestamp('2026-08-11', tz=self.live.index.tz)].copy()
        self.recent = self.chart()
        self.older = self.backfill(self.recent)
        self.market.requests.clear()
        self.market.frame = self.live
        self.now += 2 * 86400

    def go_stale(self):
        self.now += 301

    def test_fresh_cache_is_not_refetched(self):
        self.now += 299 - 2 * 86400
        self.chart()
        self.assertEqual(self.market.requests, [])

    def test_stale_cache_fetches_a_five_bar_overlap(self):
        self.go_stale()
        data = self.chart()
        self.assertEqual(self.market.requests, [{'start': '2026-08-04'}])
        self.assertEqual(data['t'][-1], '2026-08-12')
        self.assertEqual(data['revision'], self.recent['revision'])
        self.assertTrue(self.backfill(data)['complete'])
        self.assertEqual(len(self.market.requests), 1)

    def test_an_unfinished_last_bar_updates_without_invalidation(self):
        self.live.loc[pd.Timestamp('2026-08-10', tz=self.live.index.tz), 'Close'] += 3
        self.go_stale()
        data = self.chart()
        self.assertEqual(len(self.market.requests), 1)
        self.assertEqual(data['revision'], self.recent['revision'])
        self.assertEqual(data['c'][-3], self.live['Close'].iloc[-3].round(6))

    def test_a_finished_last_bar_is_checked_for_drift(self):
        self.go_stale()
        self.chart()  # Wednesday: Tuesday's candle is final now
        self.now += 86400
        self.chart()  # Thursday: so is Wednesday's
        self.market.requests.clear()
        self.live.iloc[-1, self.live.columns.get_loc('Close')] *= 1.01
        self.go_stale()
        self.assertNotEqual(self.chart()['revision'], self.recent['revision'])
        self.assertEqual(self.market.requests[-1], {'period': 'max'})

    def test_sessions_missing_from_a_refresh_stay_cached(self):
        dates = [pd.Timestamp(day, tz=self.live.index.tz) for day in ('2026-08-05', '2026-08-07')]
        self.market.frame = self.live.drop(dates[0])
        self.market.frame.loc[dates[1], 'Close'] = np.nan
        self.go_stale()
        data = self.chart()
        self.assertEqual(data['revision'], self.recent['revision'])
        self.assertEqual(data['t'][-6:], self.live.index[-6:].strftime('%Y-%m-%d').tolist())
        self.assertAlmostEqual(data['c'][-4], self.live['Close'].iloc[-4], places=5)

    def test_a_close_saved_after_the_session_is_final_before_utc_midnight(self):
        self.now = datetime(2026, 8, 12, 23, tzinfo=timezone.utc).timestamp()  # 19:00 in New York
        self.assertEqual(self.chart()['revision'], self.recent['revision'])
        self.live.iloc[-1, self.live.columns.get_loc('Close')] *= 1.01
        self.now += 86400
        self.assertNotEqual(self.chart()['revision'], self.recent['revision'])

    def test_an_unfinished_candle_missing_from_a_refresh_stays_provisional(self):
        monday = pd.Timestamp('2026-08-10', tz=self.live.index.tz)
        self.market.frame = self.live.drop(monday)
        self.go_stale()
        self.assertIn('2026-08-10', self.chart()['t'])
        self.live.loc[monday, 'Close'] += 3
        self.market.frame = self.live
        self.go_stale()
        self.assertEqual(self.chart()['revision'], self.recent['revision'])

    def test_a_missing_provisional_candle_does_not_disable_later_drift_checks(self):
        monday = pd.Timestamp('2026-08-10', tz=self.live.index.tz)
        later = pd.date_range('2026-08-13', '2026-08-21', freq='B', tz=self.live.index.tz)
        extra = pd.DataFrame(
            {col: self.live[col].iloc[-1] for col in self.live.columns},
            index=later)
        extended = pd.concat([self.live, extra])
        self.market.frame = extended.drop(monday)
        self.now = datetime(2026, 8, 21, 23, tzinfo=timezone.utc).timestamp()
        self.assertEqual(self.chart()['revision'], self.recent['revision'])
        extended.loc[extended.index >= pd.Timestamp('2026-08-11', tz=self.live.index.tz), 'Close'] *= 0.5
        self.market.frame = extended
        self.now += 86400
        self.assertNotEqual(self.chart()['revision'], self.recent['revision'])

    def test_a_refresh_without_any_settled_session_is_rejected(self):
        self.market.frame = self.live.iloc[-3:]
        self.go_stale()
        data = self.chart()
        self.assertEqual(
            (data['t'], data['revision'], data['stale']), (self.recent['t'], self.recent['revision'], True))
        self.market.frame = self.live
        data = self.chart()
        self.assertEqual((data['t'][-1], data['revision'], data['stale']), ('2026-08-12', self.recent['revision'], False))

    def test_a_missing_close_does_not_cost_a_new_listing_its_first_session(self):
        self.market = FakeMarket(listed='2026-08-11')
        before = self.chart(symbol='IPO')
        self.market.frame.iloc[0, :4] = np.nan
        self.go_stale()
        data = self.chart(symbol='IPO')
        self.assertEqual((data['t'], data['revision']), (['2026-08-11', '2026-08-12'], before['revision']))

    def assert_resynced(self):
        self.go_stale()
        data = self.chart()
        self.assertEqual(self.market.requests, [{'start': '2026-08-04'}, {'period': 'max'}])
        self.assertNotEqual(data['revision'], self.recent['revision'])
        older = self.backfill(data)
        closes = older['c'] + data['c']
        np.testing.assert_allclose(closes, self.live['Close'], atol=1e-5)
        self.now += 301
        self.assertEqual(self.chart()['revision'], data['revision'])
        self.assertEqual(len(self.market.requests), 3)

    def test_a_split_resyncs_full_history_once(self):
        self.market.split('2026-08-12')
        self.assert_resynced()

    def test_a_dividend_resyncs_full_history_once(self):
        self.live.loc[pd.Timestamp('2026-08-11', tz=self.live.index.tz), 'Dividends'] = 0.4
        self.assert_resynced()

    def test_adjusted_close_drift_resyncs_full_history(self):
        self.live.loc[self.live.index[:-2], ['Open', 'High', 'Low', 'Close']] *= 1.0002
        self.assert_resynced()

    def test_drift_within_tolerance_is_ignored(self):
        self.live.loc[self.live.index[:-2], 'Close'] *= 1.00005
        self.go_stale()
        self.assertEqual(self.chart()['revision'], self.recent['revision'])

    def test_failed_resync_never_serves_the_invalidated_history(self):
        self.market.split('2026-08-12')
        self.go_stale()
        ticker = self.market

        def fail_full_download(symbol):
            inner = ticker(symbol)
            history = inner.history
            def guarded(**kwargs):
                if kwargs.get('period') == 'max':
                    raise ConnectionError('offline')
                return history(**kwargs)
            inner.history = guarded
            return inner

        self.market = fail_full_download
        with self.assertRaises(Exception):
            self.chart()
        self.market = ticker
        self.assertAlmostEqual(self.chart()['c'][0], self.recent['c'][0] / 2, places=2)

    def test_provider_outage_marks_chart_data_stale_but_fails_analysis(self):
        self.go_stale()
        self.market.failure = ConnectionError('offline')
        data = self.chart()
        self.assertTrue(data['stale'])
        self.assertEqual(data['t'], self.recent['t'])
        with self.assertRaises(Exception):
            self.full()


class CacheSizeTest(unittest.TestCase):
    def test_location_follows_the_environment(self):
        with patch.dict(os.environ, {'OHLCV_CACHE_DIR': '/data/ohlcv'}):
            self.assertEqual(stock_data._ohlcv_cache_path(), os.path.join('/data/ohlcv', 'ohlcv.sqlite3'))
        with patch.dict(os.environ):
            os.environ.pop('OHLCV_CACHE_DIR', None)
            self.assertEqual(
                stock_data._ohlcv_cache_path(),
                os.path.join(os.path.dirname(stock_data.__file__), 'cache', 'ohlcv.sqlite3'))


if __name__ == '__main__':
    unittest.main()
