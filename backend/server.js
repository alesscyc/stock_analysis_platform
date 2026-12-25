// server.js
const path = require('path');
// Web mode reads and saves backend/.env; desktop mode passes its own ENV_FILE.
const AI_ENV_FILE = process.env.ENV_FILE || path.join(__dirname, '.env');
require('dotenv').config({ path: AI_ENV_FILE });
const express = require('express');
const compression = require('compression');
const cors = require('cors');
const { spawn } = require('child_process');
const fs = require('fs');
const { buildChatIbContext, parseChatResponse } = require('./chatSafety');
const { SETTINGS_FIELDS, readSettings, saveSettings, validateSettings } = require('./settingsEnv');
const { DEFAULT_PYTHON_SERVICE_URL, resolveBackendPort, pythonServeArgs } = require('./servicePorts');

const IB = require('ib');

const app = express();
const port = resolveBackendPort(process.env);

// Desktop mode (packaged Electron app): bind loopback only and skip the
// permissive CORS used for the browser-based web workflow.
const DESKTOP_MODE = process.env.DESKTOP_MODE === '1';
const BIND_HOST = DESKTOP_MODE ? '127.0.0.1' : process.env.BIND_HOST;
const ENV_FILE = process.env.ENV_FILE;

// In-memory cache for small upstream responses (prices, fundamentals,
// predictions, symbol search), evicting the least recently used entry. OHLCV
// history is never kept here: the analysis service's SQLite store owns it.
const CACHE_MAX_ENTRIES = 500;
class ResponseCache extends Map {
  get(key) {
    const entry = super.get(key);
    if (entry !== undefined) this.set(key, entry);
    return entry;
  }

  set(key, entry) {
    this.delete(key);
    super.set(key, entry);
    if (this.size > CACHE_MAX_ENTRIES) this.delete(this.keys().next().value);
    return this;
  }
}
const cache = new ResponseCache();
const CACHE_TTL = 5 * 60 * 1000; // 5 minutes

// Callers asking for the same key while a request is in flight share its outcome.
const inFlight = new Map();
function singleFlight(key, run) {
  let flight = inFlight.get(key);
  if (!flight) {
    flight = run().finally(() => inFlight.delete(key));
    inFlight.set(key, flight);
  }
  return flight;
}
const ALLOWED_ORDER_ACTIONS = new Set(['BUY', 'SELL']);
const ALLOWED_TIME_IN_FORCE = new Set(['DAY', 'GTC', 'IOC', 'FOK']);
const TERMINAL_ORDER_STATUSES = new Set(['Filled', 'Cancelled', 'ApiCancelled', 'Rejected']);

// Interactive Brokers Gateway portfolio cache
// Fall back to the same defaults the Settings page shows when backend/.env is absent.
const settingOrDefault = key => process.env[key] || SETTINGS_FIELDS[key].default;
const IB_HOST = settingOrDefault('IB_HOST');
const IB_PORT = Number(settingOrDefault('IB_PORT'));
const IB_CLIENT_ID = Number(settingOrDefault('IB_CLIENT_ID'));
const IB_PORTFOLIO_SYNC_TIMEOUT_MS = Number(process.env.IB_PORTFOLIO_SYNC_TIMEOUT_MS) || 30000;
const IB_ORDER_ID_WAIT_TIMEOUT_MS = Number(process.env.IB_ORDER_ID_WAIT_TIMEOUT_MS) || 15000;
const IB_OPEN_ORDERS_SYNC_TIMEOUT_MS = Number(process.env.IB_OPEN_ORDERS_SYNC_TIMEOUT_MS) || 15000;

// Finnhub API key for symbol search
const FINNHUB_KEY = process.env.FINNHUB_KEY;

// Python FastAPI microservice URL
const PYTHON_SERVICE_URL = process.env.PYTHON_SERVICE_URL || DEFAULT_PYTHON_SERVICE_URL;

// OpenAI-compatible chat API. The connection (URL and key) can be replaced at
// runtime; each request snapshots it so a save never mixes old and new values.
const AI_CONNECTION_KEYS = ['OPENAI_BASE_URL', 'OPENAI_API_KEY'];
const normalizeAiBaseUrl = (value) => String(value || '').replace(/\/+$/, '');
let aiConnection = {
  baseUrl: normalizeAiBaseUrl(process.env.OPENAI_BASE_URL),
  apiKey: process.env.OPENAI_API_KEY || '',
};
const OPENAI_MODEL = process.env.OPENAI_MODEL;
const CHAT_MARKET_FIELDS = ['Open', 'High', 'Low', 'Close', 'Volume', '10MA', '20MA', '50MA', '150MA', '200MA'];

const ib = new IB({
  host: IB_HOST,
  port: IB_PORT,
  clientId: IB_CLIENT_ID,
});

let ibConnecting = false;
let ibConnected = false;
let reconnectTimer = null;
let reconnectAttempts = 0;
let ibOfflineLogged = false;
let nextOrderId = null;
let requestingNextOrderId = false;
const orderIdWaiters = new Set();
let orderPlacementQueue = Promise.resolve();

let ibAccount = null;

let portfolioRowsByKey = new Map();
let portfolioReady = false;
let lastPortfolioError = null;
let lastPortfolioUpdatedAt = null;
const portfolioWaiters = new Set();

// Open orders tracking
let openOrdersById = new Map();
let openOrdersReady = false;
let openOrdersSnapshotInFlight = false;
let openOrdersSnapshotEndsPending = 0;
let lastOpenOrdersError = null;
let lastOpenOrdersUpdatedAt = null;
let autoOpenOrdersWarningShown = false;
const openOrdersWaiters = new Set();

function resetPortfolioSnapshot() {
  portfolioRowsByKey = new Map();
  portfolioReady = false;
}

function getPortfolioRows() {
  return Array.from(portfolioRowsByKey.values()).sort((a, b) => {
    const accountCompare = a.account.localeCompare(b.account);
    if (accountCompare !== 0) return accountCompare;
    return a.symbol.localeCompare(b.symbol);
  });
}

function resolvePortfolioWaiters() {
  const rows = getPortfolioRows();

  for (const waiter of portfolioWaiters) {
    clearTimeout(waiter.timer);
    waiter.resolve(rows);
  }

  portfolioWaiters.clear();
}

function rejectPortfolioWaiters(message) {
  for (const waiter of portfolioWaiters) {
    clearTimeout(waiter.timer);
    waiter.reject(new Error(message));
  }

  portfolioWaiters.clear();
}

function finalizePortfolioSnapshot() {
  portfolioReady = true;
  lastPortfolioError = null;
  lastPortfolioUpdatedAt = Date.now();

  resolvePortfolioWaiters();
}

function failPortfolioSnapshot(message) {
  rejectPortfolioWaiters(message);
  resetPortfolioSnapshot();
  portfolioReady = false;
  lastPortfolioError = message;
  lastPortfolioUpdatedAt = null;
}

function waitForPortfolioSnapshot(timeoutMs = IB_PORTFOLIO_SYNC_TIMEOUT_MS) {
  if (portfolioReady) {
    return Promise.resolve(getPortfolioRows());
  }

  return new Promise((resolve, reject) => {
    const waiter = {
      resolve,
      reject,
      timer: null,
    };

    waiter.timer = setTimeout(() => {
      portfolioWaiters.delete(waiter);
      reject(new Error(`Timed out waiting for IB portfolio on ${IB_HOST}:${IB_PORT}`));
    }, timeoutMs);

    portfolioWaiters.add(waiter);
  });
}

function serializePortfolioRow(row) {
  return {
    id: row.id,
    account: row.account,
    symbol: row.symbol,
    type: row.type,
    quantity: row.quantity,
    avgCost: row.avgCost,
    average_price: row.avgCost,
    costBasis: row.costBasis,
    cost_basis: row.costBasis,
    currency: row.currency,
    exchange: row.exchange,
    secType: row.secType,
  };
}

// ── IB account overview (account summary + selected-account holdings) ────────
// One long-lived account-summary subscription keeps KPI metrics for every
// managed account; a single reqAccountUpdates subscription enriches holdings
// for the account the user is looking at. Nothing here routes or places orders.
const IB_ACCOUNT_SUMMARY_REQ_ID = 9001;
const IB_ACCOUNT_SUMMARY_TAGS = [
  'AccountType',
  'NetLiquidation',
  'TotalCashValue',
  'BuyingPower',
  'ExcessLiquidity',
  'InitMarginReq',
  'MaintMarginReq',
  'GrossPositionValue',
];

let managedAccounts = [];
let managedAccountsCurrent = false;
let selectedAccount = null;
let accountOverviewActive = false;
let accountSummarySubscribed = false;
let accountSummaryReady = false;
let lastAccountSummaryError = null;
const accountSummaryUpdatedAtByAccount = new Map();
// account -> currency -> tag -> finite number or null (never merged across
// accounts or currencies).
let accountSummaryByAccount = new Map();
const accountTypeByAccount = new Map();

let accountUpdatesAccount = null;
let holdingsAccount = null;
let holdingsByKey = new Map();
let pendingHoldingsByKey = new Map();
let holdingsReady = false;
let holdingsDownloadStarted = false;
let lastHoldingsError = null;
let lastHoldingsUpdatedAt = null;
const baseCurrencyByAccount = new Map();
const exchangeRatesByAccount = new Map();

function toIsoTimestamp(timestamp) {
  return timestamp ? new Date(timestamp).toISOString() : null;
}

function parseAccountSummaryValue(value) {
  const numeric = Number(value);
  return value == null || value === '' || !Number.isFinite(numeric) ? null : numeric;
}

function applyAccountSummaryValue(account, tag, value, currency) {
  const accountKey = account || 'UNKNOWN';

  if (tag === 'AccountType') {
    accountTypeByAccount.set(accountKey, String(value ?? ''));
  }

  const currencyKey = String(currency ?? '').trim();
  let byCurrency = accountSummaryByAccount.get(accountKey);
  if (!byCurrency) {
    byCurrency = new Map();
    accountSummaryByAccount.set(accountKey, byCurrency);
  }

  let byTag = byCurrency.get(currencyKey);
  if (!byTag) {
    byTag = new Map();
    byCurrency.set(currencyKey, byTag);
  }

  byTag.set(tag, parseAccountSummaryValue(value));
  lastAccountSummaryError = null;
  accountSummaryUpdatedAtByAccount.set(accountKey, Date.now());
}

function serializeAccountMetrics(account) {
  const byCurrency = account ? accountSummaryByAccount.get(account) : null;
  if (!byCurrency) return {};

  const result = {};
  for (const [currency, byTag] of byCurrency) {
    const outputCurrency = currency === 'BASE'
      ? baseCurrencyByAccount.get(account) ?? currency
      : currency;
    result[outputCurrency] = { ...result[outputCurrency], ...Object.fromEntries(byTag) };
  }
  return result;
}

function getBaseCurrency(account) {
  const configured = baseCurrencyByAccount.get(account);
  if (/^[A-Z]{3}$/.test(configured ?? '')) return configured;

  const byCurrency = accountSummaryByAccount.get(account);
  return Array.from(byCurrency?.keys() ?? []).find(
    (currency) => /^[A-Z]{3}$/.test(currency) && Number.isFinite(byCurrency.get(currency)?.get('NetLiquidation')),
  ) ?? null;
}

function startAccountSummarySubscription() {
  if (!ibConnected || accountSummarySubscribed) return;

  accountSummarySubscribed = true;
  accountSummaryReady = false;

  try {
    ib.reqAccountSummary(IB_ACCOUNT_SUMMARY_REQ_ID, 'All', IB_ACCOUNT_SUMMARY_TAGS.join(','));
  } catch (error) {
    accountSummarySubscribed = false;
    lastAccountSummaryError = error.message || 'Failed to subscribe to IB account summary';
    console.error('[ib] Account summary subscribe failed:', lastAccountSummaryError);
  }
}

function stopAccountSummarySubscription() {
  if (!accountSummarySubscribed) return;
  accountSummarySubscribed = false;

  try {
    ib.cancelAccountSummary(IB_ACCOUNT_SUMMARY_REQ_ID);
  } catch (error) {
    console.warn('[ib] Account summary cancel failed:', error.message);
  }
}

function normalizeHolding(contract, position, marketPrice, marketValue, averageCost, unrealizedPNL, realizedPNL) {
  const quantity = Number(position) || 0;
  const symbol = contract?.symbol || contract?.localSymbol || 'UNKNOWN';

  return {
    id: buildPortfolioKey(accountUpdatesAccount, contract),
    symbol,
    localSymbol: contract?.localSymbol || symbol,
    secType: contract?.secType || '',
    currency: contract?.currency || 'USD',
    exchange: contract?.exchange || '',
    quantity,
    averageCost: Number(averageCost) || 0,
    marketPrice: Number(marketPrice) || 0,
    marketValue: Number(marketValue) || 0,
    unrealizedPnl: Number(unrealizedPNL) || 0,
    realizedPnl: Number(realizedPNL) || 0,
  };
}

function startAccountUpdatesSubscription(account) {
  if (!ibConnected || !managedAccountsCurrent || !accountOverviewActive
    || !managedAccounts.includes(account) || accountUpdatesAccount === account) return;

  const previous = accountUpdatesAccount;
  accountUpdatesAccount = account;
  if (holdingsAccount !== account) {
    holdingsAccount = account;
    holdingsByKey = new Map();
    holdingsReady = false;
    lastHoldingsUpdatedAt = null;
  }
  pendingHoldingsByKey = new Map();
  holdingsReady = false;
  holdingsDownloadStarted = false;
  lastHoldingsError = null;

  try {
    if (previous) ib.reqAccountUpdates(false, previous);
    ib.reqAccountUpdates(true, account);
  } catch (error) {
    accountUpdatesAccount = null;
    lastHoldingsError = error.message || 'Failed to subscribe to IB account updates';
    console.error('[ib] Account updates subscribe failed:', lastHoldingsError);
  }
}

function stopAccountUpdatesSubscription() {
  if (!accountUpdatesAccount) return;

  const account = accountUpdatesAccount;
  accountUpdatesAccount = null;

  try {
    ib.reqAccountUpdates(false, account);
  } catch (error) {
    console.warn('[ib] Account updates cancel failed:', error.message);
  }
}

function buildOverviewHoldings(account) {
  const baseCurrency = getBaseCurrency(account);
  const exchangeRates = exchangeRatesByAccount.get(account);
  const rows = (holdingsAccount === account ? Array.from(holdingsByKey.values()) : []).map((row) => {
    const rate = row.currency === baseCurrency ? 1 : exchangeRates?.get(row.currency);
    return { ...row, baseMarketValue: Number.isFinite(rate) ? row.marketValue * rate : null, rate };
  }).sort((a, b) => {
    const byValue = Math.abs(b.baseMarketValue ?? 0) - Math.abs(a.baseMarketValue ?? 0);
    return byValue !== 0 ? byValue : a.symbol.localeCompare(b.symbol);
  });

  const canConvertAll = rows.every((row) => Number.isFinite(row.baseMarketValue));
  const summedGross = canConvertAll
    ? rows.reduce((sum, row) => sum + Math.abs(row.baseMarketValue), 0)
    : null;
  const summaryByCurrency = accountSummaryByAccount.get(account);
  const summaryGross = (summaryByCurrency?.get(baseCurrency) ?? summaryByCurrency?.get('BASE'))
    ?.get('GrossPositionValue');
  const grossMarketValue = Number.isFinite(summaryGross) && summaryGross > 0
    ? summaryGross
    : summedGross;
  const unrealizedPnl = canConvertAll
    ? rows.reduce((sum, row) => sum + (Number.isFinite(row.unrealizedPnl) ? row.unrealizedPnl * row.rate : 0), 0)
    : null;

  return {
    baseCurrency,
    grossMarketValue,
    unrealizedPnl,
    holdings: rows.map(({ baseMarketValue, rate: _rate, ...row }) => ({
      ...row,
      weight: grossMarketValue > 0 && Number.isFinite(baseMarketValue)
        ? (Math.abs(baseMarketValue) / grossMarketValue) * 100
        : null,
    })),
  };
}

function getOpenOrders() {
  return Array.from(openOrdersById.values()).sort((a, b) => a.orderId - b.orderId);
}

function getOpenOrderKey(orderId, order) {
  const permId = Number(order?.permId);
  return Number.isFinite(permId) && permId > 0 ? `perm:${permId}` : `order:${orderId}`;
}

function getOpenOrderKeyFromValues(orderId, permId) {
  const normalizedPermId = Number(permId);
  return Number.isFinite(normalizedPermId) && normalizedPermId > 0 ? `perm:${normalizedPermId}` : `order:${orderId}`;
}

function findOpenOrderEntry(orderRef) {
  const normalizedRef = String(orderRef ?? '').trim();
  if (!normalizedRef) return null;

  const exactOrder = openOrdersById.get(normalizedRef);
  if (exactOrder) return [normalizedRef, exactOrder];

  const numericRef = Number(normalizedRef);
  if (Number.isInteger(numericRef)) {
    const numericKeyOrder = openOrdersById.get(numericRef);
    if (numericKeyOrder) return [numericRef, numericKeyOrder];

    const matchingEntries = Array.from(openOrdersById.entries())
      .filter(([, order]) => order.orderId === numericRef || order.permId === numericRef);

    if (matchingEntries.length === 1) {
      return matchingEntries[0];
    }
  }

  return null;
}

function findOpenOrderEntryByStatus(orderId, permId) {
  const orderKey = getOpenOrderKeyFromValues(orderId, permId);
  const exactOrder = openOrdersById.get(orderKey);
  if (exactOrder) return [orderKey, exactOrder];

  const matches = Array.from(openOrdersById.entries()).filter(([, order]) => {
    if (Number.isFinite(Number(permId)) && Number(permId) > 0) {
      return order.permId === Number(permId) || order.orderId === orderId;
    }
    return order.orderId === orderId;
  });

  return matches.length === 1 ? matches[0] : null;
}

function hasAmbiguousIbOrderId(order) {
  return Array.from(openOrdersById.values())
    .filter((candidate) => candidate.orderId === order.orderId)
    .length > 1;
}

function trackSubmittedOpenOrder(orderId, order) {
  const orderKey = getOpenOrderKeyFromValues(orderId, order.permId);
  openOrdersById.set(orderKey, {
    id: orderKey,
    permId: null,
    ...order,
    orderId,
  });
}

function resolveOpenOrdersWaiters() {
  const orders = getOpenOrders();

  for (const waiter of openOrdersWaiters) {
    clearTimeout(waiter.timer);
    waiter.resolve(orders);
  }

  openOrdersWaiters.clear();
}

function rejectOpenOrdersWaiters(message) {
  for (const waiter of openOrdersWaiters) {
    clearTimeout(waiter.timer);
    waiter.reject(new Error(message));
  }

  openOrdersWaiters.clear();
}

function finalizeOpenOrdersSnapshot() {
  openOrdersReady = true;
  openOrdersSnapshotInFlight = false;
  openOrdersSnapshotEndsPending = 0;
  lastOpenOrdersError = null;
  lastOpenOrdersUpdatedAt = Date.now();

  resolveOpenOrdersWaiters();
}

function failOpenOrdersSnapshot(message) {
  openOrdersReady = false;
  openOrdersSnapshotInFlight = false;
  openOrdersSnapshotEndsPending = 0;
  lastOpenOrdersError = message;
  lastOpenOrdersUpdatedAt = null;

  rejectOpenOrdersWaiters(message);
}

function requestOpenOrdersSnapshot() {
  if (!ibConnected) {
    failOpenOrdersSnapshot('IB Gateway is not connected');
    return;
  }

  if (openOrdersSnapshotInFlight) return;

  openOrdersById = new Map();
  openOrdersReady = false;
  openOrdersSnapshotInFlight = true;
  openOrdersSnapshotEndsPending = 0;
  lastOpenOrdersError = null;

  if (IB_CLIENT_ID === 0) {
    ib.reqAutoOpenOrders(true);
    openOrdersSnapshotEndsPending += 1;
    ib.reqOpenOrders();
  } else if (!autoOpenOrdersWarningShown) {
    autoOpenOrdersWarningShown = true;
    console.warn('[ib] To include manual TWS/IBKR open orders, connect with IB_CLIENT_ID=0 so reqAutoOpenOrders(true) can bind them');
  }

  openOrdersSnapshotEndsPending += 1;
  ib.reqAllOpenOrders();
}

function waitForOpenOrdersSnapshot(timeoutMs = IB_OPEN_ORDERS_SYNC_TIMEOUT_MS, forceRefresh = false) {
  if (openOrdersReady && !forceRefresh) {
    return Promise.resolve(getOpenOrders());
  }

  return new Promise((resolve, reject) => {
    const waiter = {
      resolve,
      reject,
      timer: null,
    };

    waiter.timer = setTimeout(() => {
      openOrdersWaiters.delete(waiter);
      reject(new Error(`Timed out waiting for IB open orders on ${IB_HOST}:${IB_PORT}`));
    }, timeoutMs);

    openOrdersWaiters.add(waiter);

    try {
      requestOpenOrdersSnapshot();
    } catch (error) {
      openOrdersWaiters.delete(waiter);
      clearTimeout(waiter.timer);
      failOpenOrdersSnapshot(error.message);
      reject(error);
    }
  });
}

function normalizeOrderPrice(price) {
  const value = Number(price);
  return Number.isFinite(value) && value > 0 && Math.abs(value) < 1e100 ? value : null;
}

function serializeOpenOrder(orderId, contract, order, orderState, existingOrder) {
  const limitPrice = normalizeOrderPrice(order?.lmtPrice)
    ?? normalizeOrderPrice(order?.auxPrice)
    ?? normalizeOrderPrice(existingOrder?.limitPrice);
  const permId = Number(order?.permId || existingOrder?.permId || 0);

  return {
    id: getOpenOrderKey(orderId, order),
    orderId,
    permId: Number.isFinite(permId) && permId > 0 ? permId : null,
    symbol: contract?.symbol || 'UNKNOWN',
    action: order?.action || 'UNKNOWN',
    orderType: order?.orderType || existingOrder?.orderType || 'UNKNOWN',
    quantity: Number(order?.totalQuantity || order?.qty || 0),
    limitPrice,
    status: orderState?.status || 'UNKNOWN',
    filled: Number(orderState?.filled || 0),
    remaining: Number(orderState?.remaining || 0),
    tif: order?.tif || existingOrder?.tif || 'DAY',
    parentId: Number(order?.parentId || existingOrder?.parentId || 0),
    bracketRole: existingOrder?.bracketRole,
    canModify: Number.isInteger(Number(orderId)) && Number(orderId) !== 0,
  };
}

function resetOpenOrders() {
  openOrdersById = new Map();
  openOrdersReady = false;
  openOrdersSnapshotInFlight = false;
  openOrdersSnapshotEndsPending = 0;
  lastOpenOrdersError = null;
  lastOpenOrdersUpdatedAt = null;
}


function resolveOrderIdWaiters(orderId) {
  for (const waiter of orderIdWaiters) {
    clearTimeout(waiter.timer);
    waiter.resolve(orderId);
  }

  orderIdWaiters.clear();
}

function rejectOrderIdWaiters(message) {
  for (const waiter of orderIdWaiters) {
    clearTimeout(waiter.timer);
    waiter.reject(new Error(message));
  }

  orderIdWaiters.clear();
}

function waitForNextOrderId(timeoutMs = IB_ORDER_ID_WAIT_TIMEOUT_MS) {
  if (nextOrderId !== null) {
    return Promise.resolve(nextOrderId);
  }

  return new Promise((resolve, reject) => {
    const waiter = {
      resolve,
      reject,
      timer: null,
    };

    waiter.timer = setTimeout(() => {
      orderIdWaiters.delete(waiter);
      requestingNextOrderId = false;
      reject(new Error('Timed out waiting for next IB order id'));
    }, timeoutMs);

    orderIdWaiters.add(waiter);
  });
}

function enqueueOrderPlacement(task) {
  const run = orderPlacementQueue.then(() => task());
  orderPlacementQueue = run.catch(() => {});
  return run;
}

function normalizeTimeInForce(tif) {
  const normalized = String(tif || 'DAY').trim().toUpperCase();
  return ALLOWED_TIME_IN_FORCE.has(normalized) ? normalized : 'DAY';
}

function buildStockContract(symbol) {
  return ib.contract.stock(symbol, 'SMART', 'USD');
}

function buildLimitOrder(action, quantity, price, tif, transmit = true) {
  const order = ib.order.limit(action, quantity, price, transmit);
  order.tif = tif;
  order.transmit = transmit;
  if (ibAccount) {
    order.account = ibAccount;
  }
  return order;
}

function getOppositeAction(action) {
  return action === 'BUY' ? 'SELL' : 'BUY';
}

function buildBracketOrders(action, quantity, entryPrice, takeProfitPrice, stopLossPrice, tif, parentOrderId) {
  const exitAction = getOppositeAction(action);
  const parentOrder = buildLimitOrder(action, quantity, entryPrice, tif, false);
  const takeProfitOrder = buildLimitOrder(exitAction, quantity, takeProfitPrice, tif, false);
  const stopLossOrder = {
    action: exitAction,
    totalQuantity: quantity,
    orderType: 'STP',
    auxPrice: stopLossPrice,
    parentId: parentOrderId,
    tif,
    transmit: true,
  };

  if (ibAccount) {
    stopLossOrder.account = ibAccount;
  }

  takeProfitOrder.parentId = parentOrderId;

  return [parentOrder, takeProfitOrder, stopLossOrder];
}

function scheduleReconnect() {
  if (reconnectTimer) return;

  reconnectAttempts += 1;
  const delayMs = Math.min(30000, 1000 * reconnectAttempts);

  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connectIbGateway();
  }, delayMs);
}

function connectIbGateway() {
  if (ibConnecting || ibConnected) return;

  ibConnecting = true;

  try {
    if (reconnectAttempts === 0) {
      console.log(`[ib] Connecting to IB Gateway at ${IB_HOST}:${IB_PORT} (clientId ${IB_CLIENT_ID})`);
    }
    ib.connect();
  } catch (error) {
    ibConnecting = false;
    failPortfolioSnapshot(error.message);
    scheduleReconnect();
  }
}

function buildPortfolioKey(account, contract) {
  return [
    account || '',
    contract?.conId || '',
    contract?.symbol || '',
    contract?.localSymbol || '',
    contract?.secType || '',
    contract?.currency || '',
    contract?.exchange || '',
  ].join('|');
}

function normalizePortfolioRow(account, contract, position, avgCost) {
  const quantity = Number(position) || 0;
  const averageCost = Number(avgCost) || 0;
  const symbol = contract?.symbol || contract?.localSymbol || 'UNKNOWN';
  const type = quantity < 0 ? 'sell' : 'buy';
  const costBasis = Math.abs(quantity) * averageCost;

  return {
    id: buildPortfolioKey(account, contract),
    account: account || 'UNKNOWN',
    symbol,
    type,
    localSymbol: contract?.localSymbol || symbol,
    secType: contract?.secType || '',
    currency: contract?.currency || 'USD',
    exchange: contract?.exchange || '',
    quantity,
    avgCost: averageCost,
    costBasis,
  };
}

function upsertPortfolioPosition(account, contract, position, avgCost) {
  const row = normalizePortfolioRow(account, contract, position, avgCost);
  portfolioRowsByKey.set(row.id, row);
  lastPortfolioUpdatedAt = Date.now();
  lastPortfolioError = null;
}

ib.on('connected', () => {
  ibConnecting = false;
  ibConnected = true;
  reconnectAttempts = 0;
  ibOfflineLogged = false;
  lastPortfolioError = null;
  nextOrderId = null;
  requestingNextOrderId = false;

  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }

  console.log(`[ib] Connected to IB Gateway at ${IB_HOST}:${IB_PORT}`);
  resetPortfolioSnapshot();
  resetOpenOrders();
  accountSummarySubscribed = false;
  accountSummaryReady = false;
  accountUpdatesAccount = null;
  managedAccountsCurrent = false;

  setImmediate(() => {
    try {
      requestingNextOrderId = true;
      ib.reqIds(1);
      ib.reqPositions();
      ib.reqManagedAccts();
      requestOpenOrdersSnapshot();
    } catch (error) {
      requestingNextOrderId = false;
      failPortfolioSnapshot(error.message);
      failOpenOrdersSnapshot(error.message);
      scheduleReconnect();
    }
  });

  setImmediate(() => {
    startAccountSummarySubscription();
  });
});

ib.on('managedAccounts', (accountsList) => {
  if (accountsList) {
    const accounts = String(accountsList).split(',').map(s => s.trim()).filter(Boolean);
    if (accounts.length > 1) {
      ibAccount = accounts[1];
      console.log(`[ib] Multiple accounts detected. Using second account: ${ibAccount}`);
    } else if (accounts.length === 1) {
      ibAccount = accounts[0];
      console.log(`[ib] Account resolved: ${ibAccount}`);
    }

    if (accounts.length > 0) {
      managedAccounts = accounts;
      managedAccountsCurrent = true;
      // Selection only decides what the overview shows; order routing keeps
      // using ibAccount below.
      if (!selectedAccount || !accounts.includes(selectedAccount)) {
        selectedAccount = accounts.includes(ibAccount) ? ibAccount : accounts[0];
      }
      if (accountOverviewActive) startAccountUpdatesSubscription(selectedAccount);
    }
  }
});

ib.on('nextValidId', (orderId) => {
  const normalizedOrderId = Number(orderId);

  if (!Number.isInteger(normalizedOrderId)) {
    console.warn('[ib] Ignoring invalid nextValidId value:', orderId);
    return;
  }

  nextOrderId = normalizedOrderId;
  requestingNextOrderId = false;
  resolveOrderIdWaiters(nextOrderId);
  console.log(`[ib] Next order id ready: ${nextOrderId}`);
});

ib.on('disconnected', () => {
  const wasConnected = ibConnected || ibConnecting;
  if (ibConnected) {
    console.warn('[ib] Disconnected from IB Gateway; retrying automatically');
    ibOfflineLogged = true;
  }
  ibConnecting = false;
  ibConnected = false;
  nextOrderId = null;
  requestingNextOrderId = false;
  rejectOrderIdWaiters('IB Gateway disconnected');

  if (wasConnected) {
    failPortfolioSnapshot('IB Gateway disconnected');
    failOpenOrdersSnapshot('IB Gateway disconnected');
    // Keep the last account snapshot visible; only its freshness changes.
    accountSummarySubscribed = false;
    accountSummaryReady = false;
    accountUpdatesAccount = null;
    managedAccountsCurrent = false;
    scheduleReconnect();
  }
});

ib.on('error', (error, request) => {
  const message = error?.message || 'Unknown IB Gateway error';
  const offlineError = !ibConnected && ['ECONNREFUSED', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH', 'ECONNRESET', 'ENOTFOUND'].includes(error?.code);
  if (offlineError) {
    if (!ibOfflineLogged) {
      console.warn(`[ib] IB Gateway offline at ${IB_HOST}:${IB_PORT}; retrying automatically (${message})`);
      ibOfflineLogged = true;
    }
  } else {
    console.error('[ib] Error:', message);
  }
  lastPortfolioError = message;

  if (!portfolioReady) {
    failPortfolioSnapshot(message);
  }

  if (openOrdersSnapshotInFlight) {
    failOpenOrdersSnapshot(message);
  }

  if (Number(request?.id ?? request) === IB_ACCOUNT_SUMMARY_REQ_ID) {
    try {
      ib.cancelAccountSummary(IB_ACCOUNT_SUMMARY_REQ_ID);
    } catch (cancelError) {
      console.warn('[ib] Account summary recovery cancel failed:', cancelError.message);
    }
    accountSummarySubscribed = false;
    accountSummaryReady = false;
    lastAccountSummaryError = message;
  }

  if (!ibConnected) {
    ibConnecting = false;
    nextOrderId = null;
    requestingNextOrderId = false;
    accountSummarySubscribed = false;
    accountSummaryReady = false;
    accountUpdatesAccount = null;
    lastAccountSummaryError = message;
    if (!holdingsReady) lastHoldingsError = message;
    rejectOrderIdWaiters(message);
    scheduleReconnect();
  }
});

ib.on('orderStatus', (id, status, filled, remaining, avgFillPrice, permId) => {
  console.log(
    `[ib] Order ${id} status=${status} filled=${filled} remaining=${remaining} avgFillPrice=${avgFillPrice}`
  );

  const orderEntry = findOpenOrderEntryByStatus(id, permId);
  
  // Inactive bracket children are still active orders in IB, so keep them visible.
  if (TERMINAL_ORDER_STATUSES.has(status)) {
    if (orderEntry) {
      openOrdersById.delete(orderEntry[0]);
    }
    return;
  }

  const existingOrder = orderEntry?.[1];
  if (existingOrder) {
    openOrdersById.set(orderEntry[0], {
      ...existingOrder,
      status,
      filled: Number(filled || 0),
      remaining: Number(remaining || existingOrder.remaining || 0),
      avgFillPrice: Number(avgFillPrice || 0),
    });
  }
});

ib.on('position', (account, contract, position, avgCost) => {
  if (!ibConnected) return;
  upsertPortfolioPosition(account, contract, position, avgCost);
});

ib.on('positionEnd', () => {
  if (!ibConnected) return;
  finalizePortfolioSnapshot();

  const updatedAt = lastPortfolioUpdatedAt
    ? new Date(lastPortfolioUpdatedAt).toISOString()
    : 'unknown';
  console.log(`[ib] Portfolio snapshot updated with ${getPortfolioRows().length} position(s) at ${updatedAt}`);
});

ib.on('accountSummary', (reqId, account, tag, value, currency) => {
  if (Number(reqId) !== IB_ACCOUNT_SUMMARY_REQ_ID) return;
  applyAccountSummaryValue(account, tag, value, currency);
});

ib.on('accountSummaryEnd', (reqId) => {
  if (Number(reqId) !== IB_ACCOUNT_SUMMARY_REQ_ID) return;
  accountSummaryReady = true;
  lastAccountSummaryError = null;
  console.log(`[ib] Account summary complete for ${accountSummaryByAccount.size} account(s)`);
});

ib.on('updateAccountValue', (key, value, currency, accountName) => {
  if (!accountUpdatesAccount || accountName !== accountUpdatesAccount) return;

  if (!holdingsReady) holdingsDownloadStarted = true;
  lastHoldingsUpdatedAt = Date.now();

  if (key === 'Currency' && /^[A-Z]{3}$/.test(String(value ?? ''))) {
    baseCurrencyByAccount.set(accountName, String(value));
  }

  if (key === 'ExchangeRate') {
    const rate = Number(value);
    if (!Number.isFinite(rate) || !currency) return;
    let rates = exchangeRatesByAccount.get(accountName);
    if (!rates) {
      rates = new Map();
      exchangeRatesByAccount.set(accountName, rates);
    }
    rates.set(currency, rate);
  }
});

ib.on('updateAccountTime', () => {
  if (accountUpdatesAccount) lastHoldingsUpdatedAt = Date.now();
});

ib.on('updatePortfolio', (contract, position, marketPrice, marketValue, averageCost, unrealizedPNL, realizedPNL, accountName) => {
  if (!ibConnected) return;

  const account = accountName || accountUpdatesAccount;
  if (!accountUpdatesAccount || account !== accountUpdatesAccount) return;

  const row = normalizeHolding(contract, position, marketPrice, marketValue, averageCost, unrealizedPNL, realizedPNL);
  if (!holdingsReady) holdingsDownloadStarted = true;
  const target = holdingsReady ? holdingsByKey : pendingHoldingsByKey;
  if (row.quantity === 0) target.delete(row.id);
  else target.set(row.id, row);
  lastHoldingsError = null;
  if (holdingsReady) lastHoldingsUpdatedAt = Date.now();
});

ib.on('accountDownloadEnd', (accountName) => {
  if (!ibConnected) return;
  if (!accountUpdatesAccount || accountName !== accountUpdatesAccount) return;
  if (!holdingsDownloadStarted) return;

  holdingsByKey = pendingHoldingsByKey;
  pendingHoldingsByKey = new Map();
  holdingsReady = true;
  holdingsDownloadStarted = false;
  lastHoldingsError = null;
  lastHoldingsUpdatedAt = Date.now();
  console.log(`[ib] Account updates complete for ${accountName} with ${holdingsByKey.size} holding(s)`);
});

ib.on('openOrder', (orderId, contract, order, orderState) => {
  if (!ibConnected) return;
  const orderKey = getOpenOrderKey(orderId, order);
  const serialized = serializeOpenOrder(orderId, contract, order, orderState, openOrdersById.get(orderKey));
  openOrdersById.set(orderKey, serialized);
  const priceLabel = serialized.limitPrice == null ? 'market' : `$${serialized.limitPrice}`;
  const permIdLabel = serialized.permId ? ` permId=${serialized.permId}` : '';
  console.log(`[ib] Open order ${orderId}${permIdLabel}: ${serialized.symbol} ${serialized.action} ${serialized.orderType} ${serialized.quantity} @ ${priceLabel} (status: ${serialized.status})`);
});

ib.on('openOrderEnd', () => {
  if (!ibConnected) return;
  if (openOrdersSnapshotEndsPending > 1) {
    openOrdersSnapshotEndsPending -= 1;
    return;
  }
  finalizeOpenOrdersSnapshot();
  const updatedAt = lastOpenOrdersUpdatedAt
    ? new Date(lastOpenOrdersUpdatedAt).toISOString()
    : 'unknown';
  console.log(`[ib] Open orders snapshot complete with ${getOpenOrders().length} order(s) at ${updatedAt}`);
});

if (!DESKTOP_MODE) app.use(cors());
app.use(compression());
app.use(express.json({ limit: '1mb' }));

app.get('/api/settings', (_req, res) => {
  if (!DESKTOP_MODE || !ENV_FILE) return res.status(404).json({ error: 'Desktop settings are unavailable' });
  try {
    res.json(readSettings(ENV_FILE, process.env));
  } catch (error) {
    res.status(500).json({ error: `Could not read settings: ${error.message}` });
  }
});

app.put('/api/settings', (req, res) => {
  if (!DESKTOP_MODE || !ENV_FILE) return res.status(404).json({ error: 'Desktop settings are unavailable' });
  try {
    res.json({ ...saveSettings(ENV_FILE, req.body), restartRequired: true });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

const LOOPBACK_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]']);
const LOOPBACK_ADDRESSES = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

// The AI chat connection decides where the saved API key is sent, so only the
// local app may read or change it: a loopback client (the desktop app or the
// Vite dev proxy), a loopback Host (blocks DNS rebinding), and, when the
// browser sends one, a loopback Origin (blocks other websites despite CORS).
function isLocalAppRequest(req) {
  const isLoopbackUrl = (value) => {
    try {
      return LOOPBACK_HOSTNAMES.has(new URL(value).hostname);
    } catch {
      return false;
    }
  };
  const { host, origin } = req.headers;
  return LOOPBACK_ADDRESSES.has(req.socket?.remoteAddress)
    && typeof host === 'string' && isLoopbackUrl(`http://${host}`)
    && (origin === undefined || isLoopbackUrl(origin));
}

function aiConnectionResponse() {
  return {
    settings: { OPENAI_BASE_URL: aiConnection.baseUrl },
    configuredSecrets: { OPENAI_API_KEY: aiConnection.apiKey.length > 0 },
  };
}

app.get('/api/settings/ai-connection', (req, res) => {
  if (!isLocalAppRequest(req)) {
    return res.status(403).json({ error: 'AI chat connection settings are only available to the local app' });
  }
  res.json(aiConnectionResponse());
});

app.put('/api/settings/ai-connection', (req, res) => {
  if (!isLocalAppRequest(req)) {
    return res.status(403).json({ error: 'AI chat connection settings are only available to the local app' });
  }
  let updates;
  try {
    updates = validateSettings(req.body, AI_CONNECTION_KEYS);
    saveSettings(AI_ENV_FILE, updates, AI_CONNECTION_KEYS);
  } catch (error) {
    return res.status(400).json({ error: error.message });
  }
  // Apply only after the env file was written, so a failed save keeps the
  // running connection unchanged.
  aiConnection = {
    baseUrl: Object.hasOwn(updates, 'OPENAI_BASE_URL') ? normalizeAiBaseUrl(updates.OPENAI_BASE_URL) : aiConnection.baseUrl,
    apiKey: updates.OPENAI_API_KEY ?? aiConnection.apiKey,
  };
  res.json(aiConnectionResponse());
});

function errorDetail(text) {
  try {
    return JSON.parse(text).detail || 'Python service error';
  } catch {
    return 'Python service error';
  }
}

// Which stored history Screener rows came from; chart responses say so in the body.
const HISTORY_HEADERS = ['X-History-Revision', 'X-History-Synced-At'];

app.get('/api/stock/:symbol', async (req, res) => {

  try {
    const { symbol } = req.params;
    const {
      date_range = 'max',
      interval = '1d',
      auto_predict = 'false',
      start_date,
      end_date,
      chart_only = 'false',
    } = req.query;
    
    // Input validation / whitelist
    const ALLOWED_DATE_RANGES = new Set(['max', '1y', '2y', '5y']);
    const ALLOWED_INTERVALS = new Set(['1d', '1wk', '1mo']);

    const sanitizedSymbol = String(symbol).trim().toUpperCase();
    if (!/^[A-Z0-9.\-]{1,20}$/.test(sanitizedSymbol)) {
      return res.status(400).json({ error: 'Invalid symbol' });
    }

    if (!ALLOWED_DATE_RANGES.has(date_range)) {
      return res.status(400).json({ error: 'Invalid date_range. Allowed: max, 1y, 2y, 5y' });
    }

    if (!ALLOWED_INTERVALS.has(interval)) {
      return res.status(400).json({ error: 'Invalid interval. Allowed: 1d, 1wk, 1mo' });
    }

    const hasWindow = start_date != null || end_date != null;
    const validDate = value => {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(String(value))) return false;
      const parsed = new Date(`${value}T00:00:00Z`);
      return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
    };
    if (hasWindow && (
      interval !== '1d'
      || !validDate(start_date)
      || !validDate(end_date)
      || start_date >= end_date
    )) {
      return res.status(400).json({ error: 'Daily date windows require valid start_date before end_date' });
    }

    const sanitizedAutoPredict = auto_predict === 'true' ? 'true' : 'false';

    const chartOnly = chart_only === 'true';
    const body = JSON.stringify({
      symbol: sanitizedSymbol,
      date_range,
      interval,
      auto_predict: sanitizedAutoPredict === 'true',
      start_date: start_date || null,
      end_date: end_date || null,
      include_market_cap: !chartOnly,
      chart_only: chartOnly,
    });
    const history = await singleFlight(`history-${body}`, async () => {
      const startedAt = performance.now();
      const pyRes = await fetch(`${PYTHON_SERVICE_URL}/stock_history`, {
        signal: AbortSignal.timeout(120000),
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
      });
      // Candles pass through as text; parsing them here would only add latency.
      const text = await pyRes.text();
      return {
        ok: pyRes.ok,
        text,
        source: HISTORY_HEADERS.map((name) => [name, pyRes.headers.get(name)]).filter(([, value]) => value),
        timing: [pyRes.headers.get('server-timing'), `analysis;dur=${(performance.now() - startedAt).toFixed(1)}`]
          .filter(Boolean).join(', '),
      };
    });

    if (!history.ok) {
      console.error('[python-service] Error response:', history.text);
      return res.status(502).json({ error: errorDetail(history.text) });
    }
    res.set('Server-Timing', history.timing);
    for (const [name, value] of history.source) res.set(name, value);
    res.type('json').send(history.text);

  } catch (error) {
    console.error('[python-service] Fetch failed:', error.message);
    res.status(502).json({ error: 'Could not reach Python analysis service. Is it running?' });
  }
});

app.get('/api/symbols', async (req, res) => {
  try {
    const { q } = req.query;

    if (!q || typeof q !== 'string' || q.trim().length === 0) {
      return res.json([]);
    }

    const query = q.trim().substring(0, 50); // Limit query length
    const cacheKey = `symbols-${query}`;
    const cachedData = cache.get(cacheKey);

    if (cachedData && (Date.now() - cachedData.timestamp < CACHE_TTL)) {
      console.log('Returning cached symbols for:', query);
      return res.json(cachedData.data);
    }

    if (!FINNHUB_KEY || FINNHUB_KEY === 'placeholder') {
      console.warn('FINNHUB_KEY not configured, returning empty suggestions');
      return res.json([]);
    }

    const url = `https://finnhub.io/api/v1/search?q=${encodeURIComponent(query)}&token=${FINNHUB_KEY}`;
    const response = await fetch(url, { signal: AbortSignal.timeout(10000) });

    if (!response.ok) {
      console.error('Finnhub API error:', response.status, response.statusText);
      return res.json([]);
    }

    const data = await response.json();
    const results = (data.result || [])
      .slice(0, 10)
      .map(item => ({
        symbol: item.symbol || '',
        description: item.description || '',
      }))
      .filter(item => item.symbol.length > 0);

    // Cache the result
    cache.set(cacheKey, {
      timestamp: Date.now(),
      data: results,
    });

    res.json(results);
  } catch (error) {
    console.error('Error fetching symbols:', error);
    res.json([]);
  }
});

app.get('/api/ib/status', (req, res) => {
  res.json({ connected: ibConnected });
});

// ── Lightweight current price endpoint (for watchlist polling) ──────────────
app.get('/api/price/:symbol', async (req, res) => {
  try {
    const symbol = String(req.params.symbol).trim().toUpperCase();
    if (!/^[A-Z0-9.\-]{1,20}$/.test(symbol)) {
      return res.status(400).json({ error: 'Invalid symbol' });
    }

    const cacheKey = `price-${symbol}`;
    const cachedData = cache.get(cacheKey);
    if (cachedData && (Date.now() - cachedData.timestamp < 30000)) {
      return res.json(cachedData.data);
    }

    const pyRes = await fetch(`${PYTHON_SERVICE_URL}/current_price`, {
      signal: AbortSignal.timeout(30000),
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ symbol }),
    });

    if (!pyRes.ok) {
      const errBody = await pyRes.json().catch(() => ({}));
      return res.status(502).json({ error: errBody.detail || 'Python service error' });
    }

    const result = await pyRes.json();
    cache.set(cacheKey, { timestamp: Date.now(), data: result });
    res.json(result);
  } catch (error) {
    console.error('[python-service] Price fetch failed:', error.message);
    res.status(502).json({ error: 'Could not reach Python analysis service' });
  }
});

// ── Fundamental data endpoint ───────────────────────────────────────────────
app.get('/api/fundamentals/:symbol', async (req, res) => {
  try {
    const symbol = String(req.params.symbol).trim().toUpperCase();
    if (!/^[A-Z0-9.\-]{1,20}$/.test(symbol)) {
      return res.status(400).json({ error: 'Invalid symbol' });
    }

    const cacheKey = `fundamentals-${symbol}`;
    const cachedData = cache.get(cacheKey);
    if (cachedData && (Date.now() - cachedData.timestamp < 24 * 60 * 60 * 1000)) {
      console.log('Returning cached fundamentals for:', symbol);
      return res.json(cachedData.data);
    }

    const pyRes = await fetch(`${PYTHON_SERVICE_URL}/fundamentals`, {
      signal: AbortSignal.timeout(30000),
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ symbol }),
    });

    if (!pyRes.ok) {
      const errBody = await pyRes.json().catch(() => ({}));
      return res.status(502).json({ error: errBody.detail || 'Python service error' });
    }

    const result = await pyRes.json();
    cache.set(cacheKey, { timestamp: Date.now(), data: result });
    res.json(result);
  } catch (error) {
    console.error('[python-service] Fundamentals fetch failed:', error.message);
    res.status(502).json({ error: 'Could not reach Python analysis service' });
  }
});

app.get('/api/prediction/:symbol', async (req, res) => {
  try {
    const symbol = String(req.params.symbol).trim().toUpperCase();
    if (!/^[A-Z0-9.\-]{1,20}$/.test(symbol)) {
      return res.status(400).json({ error: 'Invalid symbol' });
    }

    const cacheKey = `prediction-${symbol}`;
    const cachedData = cache.get(cacheKey);
    if (cachedData && Date.now() - cachedData.timestamp < CACHE_TTL) {
      return res.json(cachedData.data);
    }

    const prediction = await singleFlight(cacheKey, async () => {
      const pyRes = await fetch(`${PYTHON_SERVICE_URL}/prediction`, {
        signal: AbortSignal.timeout(120000),
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ symbol }),
      });
      if (!pyRes.ok) {
        const errBody = await pyRes.json().catch(() => ({}));
        return { error: errBody.detail || 'Python service error' };
      }
      const result = await pyRes.json();
      if (result.status === 'success') {
        cache.set(cacheKey, { timestamp: Date.now(), data: result });
      }
      return { result, timing: pyRes.headers?.get('server-timing') };
    });
    if (prediction.error) return res.status(502).json({ error: prediction.error });
    if (prediction.timing) res.set('Server-Timing', prediction.timing);
    res.json(prediction.result);
  } catch (error) {
    console.error('[python-service] Prediction failed:', error.message);
    res.status(502).json({ error: 'Could not reach Python analysis service' });
  }
});

app.get('/api/chat/models', async (_req, res) => {
  // Snapshot the connection so a concurrent save cannot affect this request.
  const { baseUrl, apiKey } = aiConnection;
  try {
    if (!baseUrl || !apiKey || !OPENAI_MODEL) {
      return res.status(503).json({ error: 'AI chat is not configured' });
    }

    const providerResponse = await fetch(`${baseUrl}/models`, {
      headers: { 'Authorization': `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(30000),
    });
    const providerBody = await providerResponse.json().catch(() => ({}));

    if (!providerResponse.ok) {
      return res.status(502).json({
        error: providerBody.error?.message || 'Could not load AI models',
      });
    }

    const models = [...new Set(
      (Array.isArray(providerBody.data) ? providerBody.data : [])
        .map((item) => item?.id)
        .filter((id) => typeof id === 'string' && id.trim())
        // Zen's list also includes Responses, Anthropic, and Gemini transports.
        .filter((id) => !baseUrl.startsWith('https://opencode.ai/zen/v1')
          || !/^(gpt-|claude-|gemini-|qwen)/.test(id))
    )].sort();

    if (models.length === 0) {
      return res.status(502).json({ error: 'AI provider returned no models' });
    }

    res.json({ models, defaultModel: OPENAI_MODEL });
  } catch (error) {
    console.error('[ai-chat] Model list failed:', error.message);
    res.status(502).json({ error: 'Could not reach AI provider' });
  }
});

app.post('/api/chat', async (req, res) => {
  // Snapshot the connection so a concurrent save cannot affect this request.
  const { baseUrl, apiKey } = aiConnection;
  try {
    if (!baseUrl || !apiKey || !OPENAI_MODEL) {
      return res.status(503).json({ error: 'AI chat is not configured' });
    }

    const body = req.body ?? {};
    const symbol = String(body.symbol ?? '').trim().toUpperCase();
    const interval = String(body.interval ?? '').trim();
    const model = String(body.model || OPENAI_MODEL).trim();

    if (!/^[A-Z0-9.\-]{1,20}$/.test(symbol)) {
      return res.status(400).json({ error: 'Invalid symbol' });
    }

    if (!['1d', '1wk', '1mo'].includes(interval)) {
      return res.status(400).json({ error: 'Invalid interval' });
    }

    if (!model || model.length > 200 || /[\r\n]/.test(model)) {
      return res.status(400).json({ error: 'Invalid model' });
    }

    if (!Array.isArray(body.messages) || body.messages.length === 0 || body.messages.length > 10) {
      return res.status(400).json({ error: 'Messages must contain 1 to 10 items' });
    }

    const messages = body.messages.map((message) => ({
      role: message?.role,
      content: typeof message?.content === 'string' ? message.content.trim() : '',
    }));

    if (messages.some((message) =>
      !['user', 'assistant'].includes(message.role)
      || !message.content
      || message.content.length > 4000
    )) {
      return res.status(400).json({ error: 'Invalid chat message' });
    }

    if (!Array.isArray(body.stockData) || body.stockData.length === 0 || body.stockData.length > 2000) {
      return res.status(400).json({ error: 'Stock data must contain 1 to 2000 rows' });
    }

    const marketRows = body.stockData.flatMap((row) => {
      const date = String(row?.Date ?? '');
      const close = Number(row?.Close);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(close)) return [];

      return [[
        date,
        ...CHAT_MARKET_FIELDS.map((field) => {
          const value = Number(row[field]);
          return Number.isFinite(value) ? value : '';
        }),
      ].join(',')];
    });

    if (marketRows.length === 0) {
      return res.status(400).json({ error: 'Stock data contains no valid rows' });
    }

    let portfolioRows = [];
    let pendingOrders = [];
    let positionsAvailable = false;
    let pendingOrdersAvailable = false;
    let accountMode = 'live';
    let paperSummary = null;

    if (body.accountContext?.mode === 'paper') {
      if (!Array.isArray(body.accountContext.portfolio)
        || !Array.isArray(body.accountContext.pendingOrders)
        || body.accountContext.portfolio.length > 500
        || body.accountContext.pendingOrders.length > 500) {
        return res.status(400).json({ error: 'Invalid paper account context' });
      }
      accountMode = 'paper';
      portfolioRows = body.accountContext.portfolio;
      pendingOrders = body.accountContext.pendingOrders;
      positionsAvailable = true;
      pendingOrdersAvailable = true;
      paperSummary = Object.fromEntries(['cash', 'realizedPnl', 'netLiquidation'].flatMap((field) => {
        const value = Number(body.accountContext.summary?.[field]);
        return Number.isFinite(value) ? [[field, value]] : [];
      }));
    } else if (ibConnected) {
      const [portfolioResult, ordersResult] = await Promise.allSettled([
        waitForPortfolioSnapshot(),
        waitForOpenOrdersSnapshot(IB_OPEN_ORDERS_SYNC_TIMEOUT_MS, true),
      ]);
      if (portfolioResult.status === 'fulfilled') {
        portfolioRows = portfolioResult.value.map(serializePortfolioRow);
        positionsAvailable = true;
      }
      if (ordersResult.status === 'fulfilled') {
        pendingOrders = ordersResult.value;
        pendingOrdersAvailable = true;
      }
    }

    const accountContext = {
      mode: accountMode,
      positionsAvailable,
      pendingOrdersAvailable,
      ...(paperSummary && { summary: paperSummary }),
      ...buildChatIbContext(portfolioRows, pendingOrders),
    };
    const context = [
      'You answer questions about the currently displayed stock using only the supplied data.',
      'Do not claim access to live prices, news, or outside information. If the data cannot answer a question, say so.',
      'Explain uncertainty and do not provide personalized financial advice.',
      'You may analyze the supplied read-only active account portfolio and pending orders and draft one limit order for review.',
      'You cannot submit, modify, or cancel any order. Never claim that an order was placed, changed, cancelled, or executed.',
      'A draft has no IB side effect and the user must review it and manually submit it in the existing order ticket.',
      'Use concise plain text with short paragraphs or simple bullets.',
      `Symbol: ${symbol}`,
      `Interval: ${interval}`,
      `Fundamentals: ${JSON.stringify(body.fundamentals ?? null)}`,
      `Existing AI prediction: ${JSON.stringify(body.aiPrediction ?? null)}`,
      `Read-only active account context: ${JSON.stringify(accountContext)}`,
      `Historical market data CSV (${marketRows.length} rows, oldest to newest):`,
      `Date,${CHAT_MARKET_FIELDS.join(',')}`,
      ...marketRows,
    ];

    const requestChatCompletion = async (useStructuredOutput) => {
      const outputInstructions = useStructuredOutput
        ? [
          'Return valid JSON with exactly this shape: {"answer":"text","draftOrder":null}.',
          'If the user asks for a draft, draftOrder may instead contain exactly symbol, action, quantity, orderType, limitPrice, and stopPrice.',
          'Only draft BUY or SELL whole-share LMT orders with a positive limitPrice and null stopPrice. Otherwise use null.',
        ]
        : ['Return plain text only. Do not return an order draft because structured output is unavailable for this model.'];
      const response = await fetch(`${baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model,
          messages: [{ role: 'system', content: [...context, ...outputInstructions].join('\n') }, ...messages],
          max_tokens: 800,
          stream: false,
          ...(useStructuredOutput && { response_format: { type: 'json_object' } }),
        }),
        signal: AbortSignal.timeout(60000),
      });
      return { response, body: await response.json().catch(() => ({})) };
    };

    let structuredOutput = /^deepseek-/i.test(model);
    let { response: providerResponse, body: providerBody } = await requestChatCompletion(structuredOutput);
    const structuredContent = providerBody.choices?.[0]?.message?.content;
    if (structuredOutput && (
      [400, 422].includes(providerResponse.status)
      || (providerResponse.ok && (typeof structuredContent !== 'string' || !structuredContent.trim()))
    )) {
      structuredOutput = false;
      ({ response: providerResponse, body: providerBody } = await requestChatCompletion(false));
    }

    if (!providerResponse.ok) {
      return res.status(502).json({
        error: providerBody.error?.message || 'AI provider request failed',
      });
    }

    const content = providerBody.choices?.[0]?.message?.content;
    const chatResponse = structuredOutput
      ? parseChatResponse(content)
      : (typeof content === 'string' && content.trim()
        ? { answer: content.trim(), draftOrder: null }
        : null);
    if (!chatResponse) {
      return res.status(502).json({ error: 'AI provider returned an empty response' });
    }

    res.json(chatResponse);
  } catch (error) {
    console.error('[ai-chat] Request failed:', error.message);
    res.status(502).json({ error: 'Could not reach AI provider' });
  }
});

// ── Model cache status / retrain endpoints ──────────────────────────────────
app.get('/api/model/status/:symbol', async (req, res) => {
  try {
    const symbol = String(req.params.symbol).trim().toUpperCase();
    if (!/^[A-Z0-9.\-]{1,20}$/.test(symbol)) {
      return res.status(400).json({ error: 'Invalid symbol' });
    }

    const pyRes = await fetch(`${PYTHON_SERVICE_URL}/model/status/${encodeURIComponent(symbol)}`, {
      signal: AbortSignal.timeout(10000),
    });
    const result = await pyRes.json();
    if (!pyRes.ok) return res.status(502).json({ error: result.detail || 'Python service error' });
    res.json(result);
  } catch (error) {
    console.error('[python-service] Model status failed:', error.message);
    res.status(502).json({ error: 'Could not reach Python analysis service' });
  }
});

app.post('/api/model/retrain/:symbol', async (req, res) => {
  try {
    const symbol = String(req.params.symbol).trim().toUpperCase();
    if (!/^[A-Z0-9.\-]{1,20}$/.test(symbol)) {
      return res.status(400).json({ error: 'Invalid symbol' });
    }

    const pyRes = await fetch(`${PYTHON_SERVICE_URL}/model/retrain/${encodeURIComponent(symbol)}`, {
      signal: AbortSignal.timeout(10000),
      method: 'POST',
    });
    const result = await pyRes.json();
    if (!pyRes.ok) return res.status(502).json({ error: result.detail || 'Python service error' });
    cache.delete(`prediction-${symbol}`);
    res.json(result);
  } catch (error) {
    console.error('[python-service] Model retrain failed:', error.message);
    res.status(502).json({ error: 'Could not reach Python analysis service' });
  }
});

app.post('/api/orders', async (req, res) => {
  try {
    const body = req.body ?? {};
    const symbol = String(body.symbol ?? '').trim().toUpperCase();
    const action = String(body.action ?? 'BUY').trim().toUpperCase();
    const quantity = Number(body.quantity ?? body.amount);
    const price = Number(body.price);
    const tif = normalizeTimeInForce(body.tif);
    const bracket = body.bracket && typeof body.bracket === 'object' ? body.bracket : null;
    const isBracketOrder = Boolean(bracket);
    const takeProfitPrice = Number(bracket?.takeProfitPrice ?? body.takeProfitPrice);
    const stopLossPrice = Number(bracket?.stopLossPrice ?? body.stopLossPrice);

    if (!symbol) {
      return res.status(400).json({ error: 'Symbol is required' });
    }

    if (!ALLOWED_ORDER_ACTIONS.has(action)) {
      return res.status(400).json({ error: 'Action must be BUY or SELL' });
    }

    if (!Number.isSafeInteger(quantity) || quantity <= 0) {
      return res.status(400).json({ error: 'Quantity must be a positive integer' });
    }

    if (!Number.isFinite(price) || price <= 0) {
      return res.status(400).json({ error: 'Price must be a positive number' });
    }

    if (isBracketOrder) {
      if (!Number.isFinite(takeProfitPrice) || takeProfitPrice <= 0) {
        return res.status(400).json({ error: 'Take-profit price must be a positive number' });
      }

      if (!Number.isFinite(stopLossPrice) || stopLossPrice <= 0) {
        return res.status(400).json({ error: 'Stop-loss price must be a positive number' });
      }

      if (action === 'BUY' && takeProfitPrice <= price) {
        return res.status(400).json({ error: 'Take-profit price must be above entry price for buy brackets' });
      }

      if (action === 'BUY' && stopLossPrice >= price) {
        return res.status(400).json({ error: 'Stop-loss price must be below entry price for buy brackets' });
      }

      if (action === 'SELL' && takeProfitPrice >= price) {
        return res.status(400).json({ error: 'Take-profit price must be below entry price for sell brackets' });
      }

      if (action === 'SELL' && stopLossPrice <= price) {
        return res.status(400).json({ error: 'Stop-loss price must be above entry price for sell brackets' });
      }
    }

    if (!ibConnected) {
      return res.status(503).json({ error: 'IB Gateway is not connected' });
    }

    const result = await enqueueOrderPlacement(async () => {
      if (!ibConnected) {
        const error = new Error('IB Gateway is not connected');
        error.statusCode = 503;
        throw error;
      }

      if (nextOrderId === null) {
        if (!requestingNextOrderId) {
          try {
            requestingNextOrderId = true;
            ib.reqIds(1);
          } catch (requestError) {
            requestingNextOrderId = false;
            console.warn('[ib] Failed to request next order id:', requestError.message);
          }
        }

        await waitForNextOrderId();
      }

      if (nextOrderId === null) {
        const error = new Error('IB Gateway is not ready to accept orders yet');
        error.statusCode = 503;
        throw error;
      }

      const orderId = nextOrderId;
      const contract = buildStockContract(symbol);
      const order = buildLimitOrder(action, quantity, price, tif);

      if (isBracketOrder) {
        const [parentOrder, takeProfitOrder, stopLossOrder] = buildBracketOrders(
          action,
          quantity,
          price,
          takeProfitPrice,
          stopLossPrice,
          tif,
          orderId
        );

        const takeProfitOrderId = orderId + 1;
        const stopLossOrderId = orderId + 2;

        trackSubmittedOpenOrder(orderId, {
          orderId,
          symbol,
          action,
          orderType: 'LMT',
          quantity,
          limitPrice: price,
          status: 'Submitted',
          filled: 0,
          remaining: quantity,
          tif,
          parentId: 0,
          bracketRole: 'parent',
          canModify: true,
        });

        trackSubmittedOpenOrder(takeProfitOrderId, {
          orderId: takeProfitOrderId,
          symbol,
          action: takeProfitOrder.action,
          orderType: 'LMT',
          quantity,
          limitPrice: takeProfitPrice,
          status: 'Submitted',
          filled: 0,
          remaining: quantity,
          tif,
          parentId: orderId,
          bracketRole: 'takeProfit',
          canModify: true,
        });

        trackSubmittedOpenOrder(stopLossOrderId, {
          orderId: stopLossOrderId,
          symbol,
          action: stopLossOrder.action,
          orderType: 'STP',
          quantity,
          limitPrice: stopLossPrice,
          status: 'Submitted',
          filled: 0,
          remaining: quantity,
          tif,
          parentId: orderId,
          bracketRole: 'stopLoss',
          canModify: true,
        });

        ib.placeOrder(orderId, contract, parentOrder);
        ib.placeOrder(takeProfitOrderId, contract, takeProfitOrder);
        ib.placeOrder(stopLossOrderId, contract, stopLossOrder);
        nextOrderId = orderId + 3;

        console.log(
          `[ib] Submitted ${action} bracket ${orderId}/${takeProfitOrderId}/${stopLossOrderId} for ${symbol} quantity=${quantity} entry=${price} takeProfit=${takeProfitPrice} stopLoss=${stopLossPrice} tif=${tif}`
        );

        return {
          success: true,
          message: `Bracket order submitted to IB Gateway (parent orderId ${orderId})`,
          orderId,
          childOrderIds: [takeProfitOrderId, stopLossOrderId],
          orderType: 'BRACKET',
          symbol,
          action,
          quantity,
          price,
          takeProfitPrice,
          stopLossPrice,
          tif,
        };
      }

      trackSubmittedOpenOrder(orderId, {
        orderId,
        symbol,
        action,
        orderType: 'LMT',
        quantity,
        limitPrice: price,
        status: 'Submitted',
        filled: 0,
        remaining: quantity,
        tif,
        canModify: true,
      });

      ib.placeOrder(orderId, contract, order);
      nextOrderId = orderId + 1;

      console.log(
        `[ib] Submitted ${action} order ${orderId} for ${symbol} quantity=${quantity} price=${price} tif=${tif}`
      );

      return {
        success: true,
        message: `Order submitted to IB Gateway (orderId ${orderId})`,
        orderId,
        symbol,
        action,
        quantity,
        price,
        tif,
      };
    });

    res.json(result);

  } catch (error) {
    console.error('Error submitting IB order:', error);
    res.status(error.statusCode || 500).json({ error: error.message || 'Failed to submit order to IB Gateway' });
  }
});

app.get('/api/account/overview', (req, res) => {
  try {
    const requestedAccount = String(req.query?.account ?? '').trim();

    if (requestedAccount && !managedAccounts.includes(requestedAccount)) {
      return res.status(400).json({ error: 'Unknown IB account' });
    }

    if (requestedAccount) {
      selectedAccount = requestedAccount;
    } else if (!selectedAccount || !managedAccounts.includes(selectedAccount)) {
      selectedAccount = managedAccounts.includes(ibAccount) ? ibAccount : managedAccounts[0] ?? null;
    }

    accountOverviewActive = true;

    if (ibConnected) {
      startAccountSummarySubscription();
      if (selectedAccount) startAccountUpdatesSubscription(selectedAccount);
    }

    const { holdings, grossMarketValue, unrealizedPnl, baseCurrency } = buildOverviewHoldings(selectedAccount);

    res.json({
      connected: ibConnected,
      managedAccounts: managedAccounts.slice(),
      selectedAccount,
      accountType: accountTypeByAccount.get(selectedAccount) ?? null,
      metrics: serializeAccountMetrics(selectedAccount),
      summaryReady: accountSummaryReady,
      summaryError: lastAccountSummaryError,
      summaryUpdatedAt: toIsoTimestamp(accountSummaryUpdatedAtByAccount.get(selectedAccount)),
      holdingsReady,
      holdingsError: lastHoldingsError,
      holdingsUpdatedAt: toIsoTimestamp(lastHoldingsUpdatedAt),
      grossMarketValue,
      unrealizedPnl,
      baseCurrency,
      holdings,
    });
  } catch (error) {
    console.error('Error building IB account overview:', error);
    res.status(500).json({ error: error.message || 'Failed to build account overview' });
  }
});

// Explicit cleanup so the holdings subscription is not left running after the
// overview panel is closed. Read-only: it never touches orders.
app.post('/api/account/release', (_req, res) => {
  accountOverviewActive = false;
  stopAccountUpdatesSubscription();
  res.json({ ok: true, selectedAccount });
});

app.get('/api/portfolio', async (req, res) => {
  try {
    const rows = await waitForPortfolioSnapshot();
    res.json(rows.map(serializePortfolioRow));
  } catch (error) {
    console.error('Error fetching IB portfolio:', error);
    res.status(503).json({ error: lastPortfolioError || error.message || 'Failed to fetch portfolio from IB Gateway' });
  }
});

app.get('/api/orders/pending', async (req, res) => {
  try {
    if (!ibConnected) {
      return res.status(503).json({ error: 'IB Gateway is not connected' });
    }
    
    const orders = await waitForOpenOrdersSnapshot(IB_OPEN_ORDERS_SYNC_TIMEOUT_MS, true);
    res.json(orders);
  } catch (error) {
    console.error('Error fetching pending IB orders:', error);
    res.status(503).json({ error: lastOpenOrdersError || error.message || 'Failed to fetch pending orders from IB Gateway' });
  }
});

app.patch('/api/orders/:orderRef', async (req, res) => {
  try {
    const orderRef = decodeURIComponent(String(req.params.orderRef ?? '').trim());
    const price = Number(req.body?.price);

    if (!orderRef) {
      return res.status(400).json({ error: 'Invalid order ID' });
    }

    if (!Number.isFinite(price) || price <= 0) {
      return res.status(400).json({ error: 'Price must be a positive number' });
    }

    if (!ibConnected) {
      return res.status(503).json({ error: 'IB Gateway is not connected' });
    }

    const orderEntry = findOpenOrderEntry(orderRef);
    const order = orderEntry?.[1];
    if (!order) {
      return res.status(404).json({ error: 'Order not found' });
    }

    const orderId = Number(order.orderId);
    if (!Number.isInteger(orderId) || orderId === 0) {
      return res.status(409).json({
        error: 'IB returned orderId 0 for this open order; it cannot be modified until TWS binds it to a non-zero API order ID.',
      });
    }

    if (TERMINAL_ORDER_STATUSES.has(order.status)) {
      return res.status(400).json({ error: `Order is already ${order.status.toLowerCase()}` });
    }

    if (hasAmbiguousIbOrderId(order)) {
      return res.status(409).json({
        error: 'IB returned duplicate order IDs for open orders; modify this order in IB Gateway/TWS to avoid changing the wrong order',
      });
    }

    const orderType = String(order.orderType || '').toUpperCase();
    if (orderType !== 'LMT' && orderType !== 'STP') {
      return res.status(400).json({ error: `Order type ${order.orderType || 'UNKNOWN'} cannot be modified from this app` });
    }

    const quantity = Number(order.remaining || order.quantity);
    if (!Number.isFinite(quantity) || quantity <= 0) {
      return res.status(400).json({ error: 'Order has no remaining quantity to modify' });
    }

    const updatedOrder = {
      action: order.action,
      totalQuantity: quantity,
      orderType,
      tif: normalizeTimeInForce(order.tif),
      transmit: true,
    };

    if (order.parentId) {
      updatedOrder.parentId = order.parentId;
    }

    if (ibAccount) {
      updatedOrder.account = ibAccount;
    }

    if (orderType === 'STP') {
      updatedOrder.auxPrice = price;
    } else {
      updatedOrder.lmtPrice = price;
    }

    const contract = buildStockContract(order.symbol);
    ib.placeOrder(orderId, contract, updatedOrder);

    openOrdersById.set(orderEntry[0], {
      ...order,
      limitPrice: price,
      tif: updatedOrder.tif,
      remaining: quantity,
    });

    console.log(`[ib] Modify request sent for order ${orderId}: price=${price}`);

    res.json({
      success: true,
      message: `Modify request sent for order ${orderId}`,
      orderId,
      id: order.id,
      permId: order.permId,
      symbol: order.symbol,
      action: order.action,
      quantity,
      price,
      orderType,
    });
  } catch (error) {
    console.error('Error modifying IB order:', error);
    res.status(500).json({ error: error.message || 'Failed to modify order' });
  }
});

app.post('/api/orders/:orderRef/cancel', async (req, res) => {
  try {
    const orderRef = decodeURIComponent(String(req.params.orderRef ?? '').trim());

    if (!orderRef) {
      return res.status(400).json({ error: 'Invalid order ID' });
    }

    if (!ibConnected) {
      return res.status(503).json({ error: 'IB Gateway is not connected' });
    }

    const orderEntry = findOpenOrderEntry(orderRef);
    const order = orderEntry?.[1];
    if (!order) {
      return res.status(404).json({ error: 'Order not found' });
    }

    const orderId = Number(order.orderId);
    if (!Number.isInteger(orderId) || orderId === 0) {
      return res.status(400).json({ error: 'Invalid IB order ID' });
    }

    if (TERMINAL_ORDER_STATUSES.has(order.status)) {
      return res.status(400).json({ error: `Order is already ${order.status.toLowerCase()}` });
    }

    if (hasAmbiguousIbOrderId(order)) {
      return res.status(409).json({
        error: 'IB returned duplicate order IDs for open orders; cancel this order in IB Gateway/TWS to avoid cancelling the wrong order',
      });
    }

    ib.cancelOrder(orderId);
    console.log(`[ib] Cancel request sent for order ${orderId}`);

    res.json({
      success: true,
      message: `Cancel request sent for order ${orderId}`,
      orderId,
      id: order.id,
      permId: order.permId,
    });
  } catch (error) {
    console.error('Error cancelling IB order:', error);
    res.status(500).json({ error: error.message || 'Failed to cancel order' });
  }
});

connectIbGateway();


// ── Backtest endpoint ──────────────────────────────────────────────────────
app.post('/api/backtest', async (req, res) => {
  try {
    const body = req.body ?? {};
    const symbol = String(body.symbol ?? '').trim().toUpperCase();
    const strategyConfig = body.strategyConfig;
    const capital = Number(body.capital ?? 10000);
    const dateRange = String(body.dateRange ?? '2y').trim();
    const interval = String(body.interval ?? '1d').trim();

    if (!/^[A-Z0-9.\-]{1,20}$/.test(symbol)) {
      return res.status(400).json({ error: 'Invalid symbol' });
    }

    if (!strategyConfig || typeof strategyConfig !== 'object') {
      return res.status(400).json({ error: 'Strategy config is required' });
    }

    if (!Number.isFinite(capital) || capital <= 0) {
      return res.status(400).json({ error: 'Capital must be a positive number' });
    }

    const pyRes = await fetch(`${PYTHON_SERVICE_URL}/backtest`, {
      signal: AbortSignal.timeout(45000),
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        symbol,
        strategy_config: strategyConfig,
        capital,
        date_range: dateRange,
        interval,
      }),
    });

    if (!pyRes.ok) {
      const errBody = await pyRes.json().catch(() => ({}));
      return res.status(400).json({ error: errBody.detail || 'Backtest failed' });
    }

    const result = await pyRes.json();
    res.json(result);
  } catch (error) {
    console.error('[backtest] Error:', error.message);
    res.status(502).json({ error: 'Could not reach Python analysis service' });
  }
});


// ── Python FastAPI service manager ───────────────────────────────────────────
const PYTHON_SCRIPT = path.join(__dirname, '../analysis/stock_data.py');
const PYTHON_SERVICE_EXE = process.env.PYTHON_SERVICE_EXE;
// Dev mode: prefer the repo virtualenv, which is where the analysis requirements
// are usually installed, over whatever `python` resolves to on PATH.
const DEV_PYTHON = [
  path.join(__dirname, '../.venv/Scripts/python.exe'),
  path.join(__dirname, '../.venv/bin/python'),
].find((candidate) => fs.existsSync(candidate));
let pythonProcess = null;
let pythonExiting = false;

function startPythonService() {
  if (pythonExiting) return;

  console.log('[python-service] Starting FastAPI service...');
  // Packaged desktop apps ship a PyInstaller bundle via PYTHON_SERVICE_EXE;
  // otherwise fall back to the virtualenv, or the system Python (dev mode).
  pythonProcess = PYTHON_SERVICE_EXE
    ? spawn(PYTHON_SERVICE_EXE, ['serve', ...pythonServeArgs(PYTHON_SERVICE_URL)], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    : spawn(DEV_PYTHON || 'python', [PYTHON_SCRIPT, 'serve', ...pythonServeArgs(PYTHON_SERVICE_URL)], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });

  pythonProcess.stdout.on('data', (data) => {
    process.stdout.write(`[python-service] ${data}`);
  });

  pythonProcess.stderr.on('data', (data) => {
    process.stderr.write(`[python-service] ${data}`);
    // The first request to a new server costs both sides some 40 ms of setup;
    // spend them now rather than on the first chart.
    if (String(data).includes('Uvicorn running')) fetch(`${PYTHON_SERVICE_URL}/health`).catch(() => {});
  });

  pythonProcess.on('exit', (code, signal) => {
    pythonProcess = null;
    if (!pythonExiting) {
      console.warn(`[python-service] Exited (code=${code} signal=${signal}), restarting in 2s...`);
      setTimeout(startPythonService, 2000);
    }
  });

  pythonProcess.on('error', (err) => {
    console.error('[python-service] Failed to start:', err.message);
  });
}

function stopPythonService() {
  pythonExiting = true;
  if (pythonProcess) {
    console.log('[python-service] Stopping...');
    pythonProcess.kill('SIGTERM');
    pythonProcess = null;
  }
}

function shutdown(signal) {
  console.log(`\n[server] Received ${signal}, shutting down...`);
  stopPythonService();
  stopAccountSummarySubscription();
  stopAccountUpdatesSubscription();
  try { ib.disconnect(); } catch (_) {}
  process.exit(0);
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT',  () => shutdown('SIGINT'));

startPythonService();

// ── Serve the built frontend (single-origin desktop app) ─────────────────────
// The packaged Electron app loads the UI straight from this Express server so
// the renderer and /api share an origin (no CORS, no absolute API URLs).
app.use(express.static(path.join(__dirname, '../frontend/dist')));

// Express 5 passes listen errors (e.g. EADDRINUSE) to this callback instead of
// throwing, so check it rather than reporting a server that never started.
const onListen = (err) => {
  if (err) {
    console.error(`[server] Could not listen on port ${port}: ${err.message}`);
    if (err.code === 'EADDRINUSE') {
      console.error(`[server] Another process owns port ${port}. Set BACKEND_PORT (and VITE_API_PROXY_TARGET for the frontend) to use a free port.`);
    }
    process.exit(1);
  }
  console.log(`Server running at http://${BIND_HOST || 'localhost'}:${port}`);
};

if (BIND_HOST) {
  app.listen(port, BIND_HOST, onListen);
} else {
  app.listen(port, onListen);
}
