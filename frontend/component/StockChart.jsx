import { useRef, useMemo, useEffect, useCallback, useState } from 'react';
import usePersistedState from '../src/hooks/usePersistedState';
import {
  createChart,
  CandlestickSeries,
  HistogramSeries,
  LineSeries,
  CrosshairMode,
  LineStyle,
  PriceScaleMode,
  createSeriesMarkers,
} from 'lightweight-charts';
import './StockChart.css';
import { useTranslation } from '../src/i18n/useTranslation';
import { createDrawingsPrimitive, loadDrawings, saveDrawings } from './drawings';
import { detectPricePatternsWhenIdle } from './pricePatterns';
import { detectSwingZones } from './swingZones';
import { afterPaint } from '../src/afterPaint';
import { loadWatchlist, saveWatchlist } from '../src/watchlist';
import { createPricePatternPrimitive } from './pricePatternChart';

const TWO_POINT_TOOLS = new Set(['trendline', 'ray', 'rect', 'pricerange']);

// ── MA config: key → display label and colour ─────────────
const MA_CONFIG = [
  { key: '200MA', label: '200 MA', color: '#e0e0e0' },
  { key: '150MA', label: '150 MA', color: '#f0e040' },
  { key:  '50MA', label:  '50 MA', color: '#4488ff' },
  { key:  '20MA', label:  '20 MA', color: '#00e5c8' },
  { key:  '10MA', label:  '10 MA', color: '#ff5555' },
];

const VOL_MA_CONFIG = [{ key: 'vol20MA', color: '#ffaa00' }];

// ── Horizontal Lines Primitive (custom canvas lines with centered labels) ──
// lightweight-charts v5 uses ISeriesPrimitive for custom overlays.
// Draws horizontal price lines with text labels centered on the chart.
// Supports hover-to-front: hovered label is drawn last (on top) with stronger opacity.
function createHorizontalLinesPrimitive(container) {
  const exitButtons = document.createElement('div');
  exitButtons.className = 'chart-exit-buttons';
  exitButtons.hidden = true;
  for (const field of ['stopLossPrice', 'takeProfitPrice']) {
    const button = document.createElement('button');
    button.type = 'button';
    button.dataset.previewField = field;
    exitButtons.appendChild(button);
  }
  let lines = [];
  let chart = null;
  let series = null;
  let requestUpdate = null;
  let hoveredIndex = null;

  return {
    setLines(newLines) {
      lines = newLines;
      const entry = lines.find(line => line.previewField === 'price');
      exitButtons.hidden = !entry;
      if (entry) {
        for (const button of exitButtons.children) {
          const field = button.dataset.previewField;
          const label = entry.exitLabels?.[field];
          const title = entry.exitTitles?.[field];
          button.textContent = label ?? '';
          button.title = title ?? '';
          button.setAttribute('aria-label', title ?? '');
        }
      }
      requestUpdate?.();
    },

    setHoveredIndex(index) {
      if (hoveredIndex === index) return;
      hoveredIndex = index;
      requestUpdate?.();
    },

    getLine(index) {
      return lines[index] || null;
    },

    hitTest(mouseX, mouseY) {
      if (!chart || !series || !lines || lines.length === 0) return -1;
      const mediaWidth = chart.timeScale().width();
      const cx = mediaWidth / 2;
      const fontSize = 11;
      const padX = 6;
      const padY = 3;

      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const y = series.priceToCoordinate(line.price);
        if (y === null) continue;
        if (line.draggable && Math.abs(mouseY - y) <= 6) {
          return i;
        }
        if (!line.title) continue;
        const textW = line.title.length * 7; // rough width estimate (px)
        const boxW = textW + padX * 2;
        const boxH = fontSize + padY * 2;
        const boxX = cx - boxW / 2;
        const boxY = y - boxH / 2;
        if (mouseX >= boxX && mouseX <= boxX + boxW && mouseY >= boxY && mouseY <= boxY + boxH) {
          return i;
        }
      }
      return -1;
    },

    attached(params) {
      chart = params.chart;
      series = params.series;
      requestUpdate = params.requestUpdate;
      container.appendChild(exitButtons);
    },

    detached() {
      exitButtons.remove();
      chart = null;
      series = null;
      requestUpdate = null;
    },

    paneViews() {
      return [{
        zOrder: () => 'top',
        renderer: () => ({
          draw: (target) => {
            if (!chart || !series || !lines || lines.length === 0) return;

            target.useBitmapCoordinateSpace(scope => {
              const ctx = scope.context;
              const hr = scope.horizontalPixelRatio;
              const vr = scope.verticalPixelRatio;
              const mediaSize = chart.timeScale().width();
              const left = 0;
              const right = mediaSize * hr;

              const drawLine = (line, isHovered) => {
                const y = series.priceToCoordinate(line.price);
                if (y === null) return;
                const yPx = y * vr;

                // Draw horizontal line
                ctx.beginPath();
                ctx.strokeStyle = line.color;
                ctx.lineWidth = (line.lineWidth || 1) * (isHovered ? 1.5 : 1);
                if (line.dotted) {
                  ctx.setLineDash([2 * hr, 4 * hr]);
                } else if (line.dashed) {
                  ctx.setLineDash([6 * hr, 4 * hr]);
                } else {
                  ctx.setLineDash([]);
                }
                ctx.moveTo(left, yPx);
                ctx.lineTo(right, yPx);
                ctx.stroke();
                ctx.setLineDash([]);

                if (line.title) {
                  const fontSize = Math.round(11 * hr);
                  ctx.font = `600 ${fontSize}px 'Inter', 'Helvetica Neue', Arial, sans-serif`;
                  const metrics = ctx.measureText(line.title);
                  const padX = 6 * hr;
                  const padY = 3 * vr;
                  const boxW = metrics.width + padX * 2;
                  const boxH = fontSize + padY * 2;
                  const cx = (left + right) / 2;
                  const boxX = cx - boxW / 2;
                  const boxY = yPx - boxH / 2;
                  if (line.previewField === 'price') {
                    exitButtons.style.left = `${(boxX + boxW) / hr + 8}px`;
                    exitButtons.style.top = `${y}px`;
                  }

                  ctx.fillStyle = isHovered ? line.color : '#1c2030';
                  ctx.strokeStyle = line.color;
                  ctx.lineWidth = isHovered ? 2 : 1;
                  ctx.beginPath();
                  const r = 4 * hr;
                  ctx.moveTo(boxX + r, boxY);
                  ctx.arcTo(boxX + boxW, boxY, boxX + boxW, boxY + boxH, r);
                  ctx.arcTo(boxX + boxW, boxY + boxH, boxX, boxY + boxH, r);
                  ctx.arcTo(boxX, boxY + boxH, boxX, boxY, r);
                  ctx.arcTo(boxX, boxY, boxX + boxW, boxY, r);
                  ctx.closePath();
                  ctx.fill();
                  ctx.stroke();

                  ctx.fillStyle = isHovered ? '#ffffff' : line.color;
                  ctx.textAlign = 'center';
                  // Match the CSS buttons' centered line box using the font baseline.
                  const ascent = metrics.fontBoundingBoxAscent ?? fontSize * 0.8;
                  const descent = metrics.fontBoundingBoxDescent ?? fontSize * 0.2;
                  ctx.textBaseline = 'alphabetic';
                  ctx.fillText(line.title, cx, yPx + (ascent - descent) / 2);
                }

              };

              // Draw non-hovered first
              for (let i = 0; i < lines.length; i++) {
                if (i === hoveredIndex) continue;
                drawLine(lines[i], false);
              }
              // Draw hovered last so it appears on top
              if (hoveredIndex !== null && hoveredIndex >= 0 && hoveredIndex < lines.length) {
                drawLine(lines[hoveredIndex], true);
              }
            });
          },
        }),
      }];
    },
  };
}

// ── Swing Zones Primitive (custom canvas box drawing) ──────
// lightweight-charts v5 uses ISeriesPrimitive for custom overlays.
// This draws semi-transparent rectangles between consecutive swing points.
function createSwingZonesPrimitive() {
  let zones = [];
  let chart = null;
  let series = null;
  let requestUpdate = null;

  return {
    setZones(newZones) {
      zones = newZones;
      requestUpdate?.();
    },

    attached(params) {
      chart = params.chart;
      series = params.series;
      requestUpdate = params.requestUpdate;
    },

    detached() {
      chart = null;
      series = null;
      requestUpdate = null;
    },

    paneViews() {
      return [{
        zOrder: () => 'top',
        renderer: () => ({
          draw: (target) => {
            if (!chart || !series || !zones || zones.length === 0) return;

            const timeScale = chart.timeScale();
            target.useBitmapCoordinateSpace(scope => {
              const ctx = scope.context;
              const hr = scope.horizontalPixelRatio;
              const vr = scope.verticalPixelRatio;

              for (const z of zones) {
                const x1 = timeScale.timeToCoordinate(z.time1);
                const x2 = timeScale.timeToCoordinate(z.time2);
                const y1 = series.priceToCoordinate(z.price1);
                const y2 = series.priceToCoordinate(z.price2);

                if (x1 === null || x2 === null || y1 === null || y2 === null) continue;

                const left = Math.min(x1, x2) * hr;
                const top  = Math.min(y1, y2) * vr;
                const width  = Math.abs(x2 - x1) * hr;
                const height = Math.abs(y2 - y1) * vr;

                if (width < 1 || height < 1) continue;

                ctx.strokeStyle = 'rgba(240, 180, 41, 0.85)';
                ctx.lineWidth = 2;
                ctx.strokeRect(left, top, width, height);

                // Percent change label above the box
                const pctChange = ((z.price2 - z.price1) / z.price1 * 100).toFixed(1);
                const label = pctChange + '%';
                const fontSize = Math.round(11 * hr);
                ctx.font = `bold ${fontSize}px 'Inter', 'Helvetica Neue', Arial, sans-serif`;
                ctx.fillStyle = 'rgba(240, 180, 41, 0.9)';
                ctx.textAlign = 'center';
                ctx.textBaseline = 'bottom';
                ctx.fillText(label, left + width / 2, top - 4 * vr);
              }
            });
          },
        }),
      }];
    },
  };
}

// Parse a "YYYY-MM-DD" or ISO date string to 'YYYY-MM-DD' string
// lightweight-charts expects time as 'YYYY-MM-DD' business-day strings
// or unix timestamps (seconds). We use the string form.
function toChartDate(raw) {
  if (!raw) return null;
  // Accept "YYYY-MM-DD" or "YYYY-MM-DDTHH:MM:SS..." or epoch ms
  if (typeof raw === 'number') {
    // epoch milliseconds → YYYY-MM-DD
    const d = new Date(raw);
    return d.toISOString().slice(0, 10);
  }
  // trim any time portion
  return String(raw).slice(0, 10);
}

function backtestActionsToMarkers(actions, validTimes) {
  if (!actions?.length) return [];
  return actions
    .map(a => {
      const time = toChartDate(a.date);
      if (!time || !validTimes.has(time)) return null;
      const isBuy = a.side === 'BUY';
      return {
        time,
        position: isBuy ? 'belowBar' : 'aboveBar',
        shape: isBuy ? 'arrowUp' : 'arrowDown',
        color: isBuy ? '#26a69a' : '#ef5350',
        text: isBuy ? 'B' : 'S',
      };
    })
    .filter(Boolean);
}

const NO_PAPER_ORDERS = [];
const NO_OVERLAYS = [];

// lightweight-charts re-indexes every candle for each series it is given, so
// the canvas holds a recent window until the view comes this near its left edge.
const WINDOW_CANDLES = 600;
const WINDOW_EDGE = 150;

// Index of the first candle at or after a time.
function firstIndexFrom(candles, time) {
  let low = 0;
  let high = candles.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (candles[middle].time < time) low = middle + 1;
    else high = middle;
  }
  return low;
}

// How many bars a view moves when `before` is replaced by `after`, judged by the
// newest visible candle they share; null when they share none.
function viewShift(before, after, { from, to }) {
  const oldest = Math.max(0, Math.min(Math.floor(from), before.length - 1));
  for (let i = Math.min(Math.floor(to), before.length - 1); i >= oldest; i--) {
    const index = firstIndexFrom(after, before[i].time);
    if (after[index]?.time === before[i].time) return index - i;
  }
  return null;
}

const slicePoints = (points, time) => {
  const from = firstIndexFrom(points, time);
  return from === 0 ? points : points.slice(from);
};

function StockChart({ stockData, loading = false, stockSymbol, currentInterval, onIntervalChange, aiPrediction, onTradeClick, onOrderPriceDrag, orderModification, orderPreview, onPreviewPriceDrag, ibConnected, tradingEnabled = ibConnected, accountMode = 'live', paperPosition = null, paperOrders = NO_PAPER_ORDERS, ordersRefreshToken, backtestTrades }) {
  const containerRef = useRef(null);
  const chartRef     = useRef(null);
  const renderedRef  = useRef(null); // { context, candles } on screen
  const onOrderPriceDragRef = useRef(onOrderPriceDrag);
  const dragOrderRef = useRef(null); // { order, stockSymbol, accountMode }
  const dragPreviewRef = useRef(null);
  const previewDragContextRef = useRef(null);

  // series refs — held outside React state so we don't trigger re-renders
  const candleSeriesRef  = useRef(null);
  const volumeSeriesRef  = useRef(null);
  const maSeriesRefs          = useRef({});
  const swingZonesPrimitiveRef = useRef(null);
  const pricePatternPrimitiveRef = useRef(null);
  const drawingsPrimitiveRef    = useRef(null);
  const drawingStartRef         = useRef(null);
  const activeToolRef           = useRef(null);
  const skipDrawingsSaveRef     = useRef(true);
  const vol20maSeriesRef       = useRef(null);
  const ibLinesPrimitiveRef    = useRef(null);
  const ibPriceLinesRef        = useRef([]);
  const backtestMarkersRef     = useRef(null);

  const [maVisibility, setMaVisibility] = usePersistedState('chart-ma-visibility',
    () => Object.fromEntries(MA_CONFIG.map(m => [m.key, true]))
  );
  const [swingVisibility, setSwingVisibility] = usePersistedState('chart-swing-visible', true);
  const [pricePatternVisibility, setPricePatternVisibility] = usePersistedState('chart-price-pattern-visible', () => {
    try {
      const legacy = localStorage.getItem('chart-double-bottom-visible');
      return legacy === null ? true : JSON.parse(legacy);
    } catch {
      return true;
    }
  });
  const [vol20maVisibility, setVol20maVisibility] = usePersistedState('chart-vol20ma-visibility', true);

  const [indicatorsOpen, setIndicatorsOpen] = useState(false);
  const indicatorsRef = useRef(null);

  const [watchlistAdded, setWatchlistAdded] = useState(false);
  const [ibPosition, setIbPosition] = useState(null);
  const [symbolOrders, setSymbolOrders] = useState([]);
  const [activeTool, setActiveTool] = useState(null);
  const [drawings, setDrawings] = useState(() => loadDrawings(stockSymbol));
  const [selectedDrawing, setSelectedDrawing] = useState(-1);
  const { t, language } = useTranslation();

  useEffect(() => {
    activeToolRef.current = activeTool;
    // Disable pan/zoom while a draw tool is active so drag draws, not scrolls
    chartRef.current?.applyOptions({
      handleScroll: !activeTool,
      handleScale: !activeTool,
    });
  }, [activeTool]);

  useEffect(() => {
    skipDrawingsSaveRef.current = true;
    setDrawings(loadDrawings(stockSymbol));
    setSelectedDrawing(-1);
    setActiveTool(null);
    activeToolRef.current = null;
    drawingStartRef.current = null;
    drawingsPrimitiveRef.current?.setPreview(null);
  }, [stockSymbol]);

  useEffect(() => {
    drawingsPrimitiveRef.current?.setDrawings(drawings, selectedDrawing);

    if (skipDrawingsSaveRef.current) {
      skipDrawingsSaveRef.current = false;
      return;
    }

    saveDrawings(stockSymbol, drawings);
  }, [selectedDrawing, stockSymbol, drawings]);

  const cancelDrawing = useCallback(() => {
    if (!activeToolRef.current) return false;
    drawingStartRef.current = null;
    activeToolRef.current = null;
    setActiveTool(null);
    drawingsPrimitiveRef.current?.setPreview(null);
    return true;
  }, []);

  const selectTool = useCallback((tool) => {
    drawingStartRef.current = null;
    setSelectedDrawing(-1);
    drawingsPrimitiveRef.current?.setPreview(null);
    setActiveTool(prev => (prev === tool ? null : tool));
  }, []);

  useEffect(() => {
    const handleKeyDown = (event) => {
      if (event.key === 'Escape' && cancelDrawing()) return;

      if (event.key !== 'Delete' && event.key !== 'Backspace') return;

      const target = event.target;
      const tagName = target?.tagName?.toLowerCase();
      if (tagName === 'input' || tagName === 'textarea' || target?.isContentEditable) return;
      if (selectedDrawing < 0) return;

      event.preventDefault();
      setDrawings(prev => prev.filter((_, index) => index !== selectedDrawing));
      setSelectedDrawing(-1);
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [cancelDrawing, selectedDrawing]);

  useEffect(() => {
    previewDragContextRef.current = { orderPreview, onPreviewPriceDrag, stockSymbol, accountMode };
    if (!orderPreview || orderPreview.symbol !== stockSymbol) {
      dragPreviewRef.current = null;
      chartRef.current?.applyOptions({ handleScroll: !activeToolRef.current });
      containerRef.current?.classList.remove('dragging-order-line');
    }
  }, [orderPreview, onPreviewPriceDrag, stockSymbol, accountMode]);

  // An order being dragged belongs to the symbol and account it was grabbed in.
  useEffect(() => () => {
    if (!dragOrderRef.current) return;
    dragOrderRef.current = null;
    chartRef.current?.applyOptions({ handleScroll: !activeToolRef.current });
    containerRef.current?.classList.remove('dragging-order-line');
  }, [accountMode, stockSymbol]);

  useEffect(() => {
    onOrderPriceDragRef.current = onOrderPriceDrag;
  }, [onOrderPriceDrag]);

  useEffect(() => {
    if (!orderModification?.order) return;
    const nextPrice = Number(orderModification.price);
    if (!Number.isFinite(nextPrice) || nextPrice <= 0) return;

    const orderRef = orderModification.order.id
      ?? orderModification.order.permId
      ?? orderModification.order.orderId;

    setSymbolOrders(prev => prev.map(order => {
      const candidateRef = order.id ?? order.permId ?? order.orderId;
      return candidateRef === orderRef ? { ...order, limitPrice: nextPrice } : order;
    }));
  }, [orderModification]);

  const handleAddToWatchlist = useCallback(() => {
    if (!stockSymbol) return;
    const list = loadWatchlist();
    const upper = stockSymbol.toUpperCase();
    if (!list.some(item => (item.symbol || item) === upper)) {
      list.push({ symbol: upper });
      saveWatchlist(list);
      window.dispatchEvent(new Event('watchlist-updated'));
    }
    setWatchlistAdded(true);
    setTimeout(() => setWatchlistAdded(false), 1500);
  }, [stockSymbol]);

  const intervals = [
    { value: '1d',  label: t('daily')   },
    { value: '1wk', label: t('weekly')  },
    { value: '1mo', label: t('monthly') },
  ];

  useEffect(() => {
    if (accountMode !== 'paper') return;
    setIbPosition(paperPosition);
    setSymbolOrders(paperOrders);
  }, [accountMode, paperOrders, paperPosition]);

  // The chart outlives a symbol switch, so another symbol's live position and
  // draggable orders must go before the new ones arrive.
  useEffect(() => {
    if (accountMode !== 'live') return;
    setIbPosition(null);
    setSymbolOrders([]);
  }, [accountMode, stockSymbol]);

  // ── Fetch IB portfolio position and orders for current symbol ──
  useEffect(() => {
    if (accountMode !== 'live') return;
    if (!ibConnected || !stockSymbol) {
      setIbPosition(null);
      setSymbolOrders([]);
      return;
    }

    let cancelled = false;
    const upperSymbol = stockSymbol.toUpperCase();

    async function fetchIBData() {
      try {
        const [portfolioRes, ordersRes] = await Promise.all([
          fetch('/api/portfolio'),
          fetch('/api/orders/pending'),
        ]);

        if (cancelled) return;

        let position = null;
        if (portfolioRes.ok) {
          const positions = await portfolioRes.json();
          position = positions.find(p => p.symbol === upperSymbol) || null;
        }

        let orders = [];
        if (ordersRes.ok) {
          const allOrders = await ordersRes.json();
          orders = allOrders.filter(o => o.symbol === upperSymbol);
        }

        if (!cancelled) {
          setIbPosition(position);
          setSymbolOrders(orders);
        }
      } catch {
        if (!cancelled) {
          setIbPosition(null);
          setSymbolOrders([]);
        }
      }
    }

    fetchIBData();
    return () => {
      cancelled = true;
    };
  }, [accountMode, ibConnected, stockSymbol, ordersRefreshToken]);

  // ── Transform raw API data into series arrays ────────────
  const { candleData, volumeData, maData, vol20maData } = useMemo(() => {
    if (!stockData || stockData.length === 0) {
      return { candleData: [], volumeData: [], maData: {}, vol20maData: [] };
    }

    const candle  = [];
    const volume  = [];
    const ma      = Object.fromEntries(MA_CONFIG.map(m => [m.key, []]));
    const vol20ma = [];

    for (const item of stockData) {
      const time  = toChartDate(item.Date);
      if (!time) continue;

      const open  = parseFloat(item.Open);
      const high  = parseFloat(item.High);
      const low   = parseFloat(item.Low);
      const close = parseFloat(item.Close);
      const vol   = parseInt(item.Volume, 10);

      if (isNaN(open) || isNaN(high) || isNaN(low) || isNaN(close)) continue;

      candle.push({
        time,
        open:  Math.round(open  * 100) / 100,
        high:  Math.round(high  * 100) / 100,
        low:   Math.round(low   * 100) / 100,
        close: Math.round(close * 100) / 100,
      });

      const isUp = close >= open;
      volume.push({
        time,
        value: isNaN(vol) ? 0 : vol,
        color: isUp ? 'rgba(38,166,154,0.5)' : 'rgba(239,83,80,0.5)',
      });

      for (const { key } of MA_CONFIG) {
        const raw = item[key];
        if (raw != null && raw !== '') {
          const v = Math.round(parseFloat(raw) * 100) / 100;
          if (!isNaN(v)) ma[key].push({ time, value: v });
        }
      }
      if (item.vol20MA != null) vol20ma.push({ time, value: Math.round(item.vol20MA) });
    }

    return { candleData: candle, volumeData: volume, maData: ma, vol20maData: vol20ma };
  }, [stockData]);

  // ── Overlays: only while visible, and only after the candles are painted ──
  const chartContext = `${stockSymbol}-${currentInterval}`;
  const [patternResult, setPatternResult] = useState(null);
  const [swingResult, setSwingResult] = useState(null);

  useEffect(() => {
    if (!pricePatternVisibility || !candleData.length || currentInterval !== '1d') return;
    return detectPricePatternsWhenIdle(
      () => candleData.map((c, i) => ({ ...c, volume: volumeData[i].value })),
      patterns => setPatternResult({ context: chartContext, patterns }),
    );
  }, [pricePatternVisibility, candleData, volumeData, currentInterval, chartContext]);

  useEffect(() => {
    if (!swingVisibility || !candleData.length) return;
    return afterPaint(() => setSwingResult({ context: chartContext, zones: detectSwingZones(candleData) }));
  }, [swingVisibility, candleData, chartContext]);

  // Results for another symbol or interval stay hidden until replaced.
  const pricePatterns = patternResult?.context === chartContext ? patternResult.patterns : NO_OVERLAYS;
  const swingZones = swingResult?.context === chartContext ? swingResult.zones : NO_OVERLAYS;

  // ── Candle window handed to the canvas ───────────────────
  const [fullContext, setFullContext] = useState(null); // context whose older candles were reached
  const chartContextRef = useRef(chartContext);
  const feedingRef = useRef(false);
  useEffect(() => { chartContextRef.current = chartContext; }, [chartContext]);

  // The window only ever grows to the left: whatever the user is looking at was
  // in it, and stays in it however many new candles arrive.
  const [windowFrom, setWindowFrom] = useState({ context: null, time: null });
  const windowStart = useMemo(() => {
    if (!candleData.length || fullContext === chartContext) return '';
    // A drawing needs the candles it is anchored to.
    return drawings.flatMap(d => [d.start?.time, d.end?.time])
      .concat(windowFrom.context === chartContext ? windowFrom.time : null)
      .filter(Boolean)
      .reduce((oldest, time) => (time < oldest ? time : oldest), candleData[Math.max(0, candleData.length - WINDOW_CANDLES)].time);
  }, [candleData, chartContext, fullContext, drawings, windowFrom]);
  if (windowStart && (windowFrom.context !== chartContext || windowFrom.time !== windowStart)) {
    setWindowFrom({ context: chartContext, time: windowStart });
  }

  const shownCandles = useMemo(() => slicePoints(candleData, windowStart), [candleData, windowStart]);

  const backtestMarkers = useMemo(() => {
    if (!backtestTrades?.length) return [];
    const validTimes = new Set(shownCandles.map(c => c.time));
    return backtestActionsToMarkers(backtestTrades, validTimes);
  }, [backtestTrades, shownCandles]);

  // ── Compute initial visible range ────────────────────────
  const visibleRange = useMemo(() => {
    if (!candleData || candleData.length === 0) return null;
    let count;
    switch (currentInterval) {
      case '1wk': count = 260; break;
      case '1mo': count = 120; break;
      default:    count = 252;
    }
    const from = candleData[Math.max(0, candleData.length - count)].time;
    const to   = candleData[candleData.length - 1].time;
    return { from, to };
  }, [candleData, currentInterval]);

  // ── Create / destroy chart on mount / unmount ────────────
  useEffect(() => {
    if (!containerRef.current) return;

    const chart = createChart(containerRef.current, {
      layout: {
        background:  { color: '#131722' },
        textColor:   '#8892a4',
        fontFamily:  "'Noto Sans TC', 'Inter', 'Helvetica Neue', Arial, sans-serif",
        fontSize:    12,
      },
      grid: {
        vertLines: { color: '#1e2336' },
        horzLines: { color: '#1e2336' },
      },
      crosshair: {
        mode: CrosshairMode.Normal,
        vertLine: {
          color:       '#4a5170',
          labelBackgroundColor: '#1c2030',
        },
        horzLine: {
          color:       '#4a5170',
          labelBackgroundColor: '#1c2030',
        },
      },
      rightPriceScale: {
        mode:          PriceScaleMode.Logarithmic,
        borderColor:   '#2a2f45',
        textColor:     '#8892a4',
        scaleMargins:  { top: 0.05, bottom: 0.25 },
      },
      timeScale: {
        borderColor:    '#2a2f45',
        timeVisible:    false,
        secondsVisible: false,
        rightOffset:    10,
        barSpacing:     6,
      },
      // No built-in tooltip needed — user specified none
      handleScroll: true,
      handleScale:  true,
    });

    chartRef.current = chart;

    // ── Candlestick series ──────────────────────────────────
    const candleSeries = chart.addSeries(CandlestickSeries, {
      upColor:          '#26a69a',
      downColor:        '#ef5350',
      borderUpColor:    '#26a69a',
      borderDownColor:  '#ef5350',
      wickUpColor:      '#26a69a',
      wickDownColor:    '#ef5350',
      priceScaleId:     'right',
    });
    candleSeriesRef.current = candleSeries;

    backtestMarkersRef.current = createSeriesMarkers(candleSeries, []);

    // ── Swing zones primitive (custom canvas boxes) ──────────
    const swingPrimitive = createSwingZonesPrimitive();
    candleSeries.attachPrimitive(swingPrimitive);
    swingZonesPrimitiveRef.current = swingPrimitive;

    const pricePatternPrimitive = createPricePatternPrimitive();
    candleSeries.attachPrimitive(pricePatternPrimitive);
    pricePatternPrimitiveRef.current = pricePatternPrimitive;

    // ── User drawings primitive ──────────────────────────────
    const drawingsPrimitive = createDrawingsPrimitive();
    candleSeries.attachPrimitive(drawingsPrimitive);
    drawingsPrimitiveRef.current = drawingsPrimitive;

    // ── Horizontal IB lines primitive (custom canvas lines) ───
    const ibLinesPrimitive = createHorizontalLinesPrimitive(containerRef.current);
    candleSeries.attachPrimitive(ibLinesPrimitive);
    ibLinesPrimitiveRef.current = ibLinesPrimitive;

    // ── Volume histogram on an overlay price scale ──────────
    const volumeSeries = chart.addSeries(HistogramSeries, {
      priceFormat:  { type: 'volume' },
      priceScaleId: 'volume',
    });
    chart.priceScale('volume').applyOptions({
      scaleMargins: { top: 0.8, bottom: 0 },
    });
    volumeSeriesRef.current = volumeSeries;

    // ── MA line series ──────────────────────────────────────
    maSeriesRefs.current = {};
    for (const { key, color } of MA_CONFIG) {
      const maSeries = chart.addSeries(LineSeries, {
        color,
        lineWidth:    2,
        priceScaleId: 'right',
        crosshairMarkerVisible: false,
        lastValueVisible:       false,
        priceLineVisible:       false,
      });
      maSeriesRefs.current[key] = maSeries;
    }

    // ── Vol 20 MA line series (on volume price scale) ───────
    const vol20maSeries = chart.addSeries(LineSeries, {
      color:        '#ffaa00',
      lineWidth:    2,
      priceScaleId: 'volume',
      crosshairMarkerVisible: false,
      lastValueVisible:       false,
      priceLineVisible:       false,
    });
    vol20maSeriesRef.current = vol20maSeries;

    // ── Attach older candles when the view gets near them ───
    chart.timeScale().subscribeVisibleLogicalRangeChange(range => {
      // Ranges reported while new candles are going in describe neither view.
      if (range && range.from < WINDOW_EDGE && !feedingRef.current) setFullContext(chartContextRef.current);
    });

    // ── Resize observer ─────────────────────────────────────
    const ro = new ResizeObserver(entries => {
      for (const entry of entries) {
        const { width, height } = entry.contentRect;
        chart.resize(width, height);
      }
    });
    const containerEl = containerRef.current;
    ro.observe(containerEl);

    // ── Mouse drag for pending IB order price lines ──────────
    const getMousePoint = (e) => {
      const rect = containerEl.getBoundingClientRect();
      return {
        x: e.clientX - rect.left,
        y: e.clientY - rect.top,
      };
    };

    const getPriceFromY = (y) => {
      const series = candleSeriesRef.current;
      if (!series || typeof series.coordinateToPrice !== 'function') return null;
      const price = series.coordinateToPrice(y);
      if (!Number.isFinite(price) || price <= 0) return null;
      return Math.round(price * 100) / 100;
    };

    const getChartPoint = (e) => {
      const point = getMousePoint(e);
      const time = chart.timeScale().coordinateToTime(point.x);
      const price = candleSeries.coordinateToPrice(point.y);
      if (time == null || !Number.isFinite(price)) return null;
      return { time, price: Math.round(price * 100) / 100 };
    };

    // Drag + click-click share one gesture: first press sets start; drag-release
    // or second click finishes. Tiny move on first click stays click-click.
    // hline: one click (mousedown → mouseup) commits a price level.
    const DRAW_MOVE_PX = 4;
    let drawPointerDown = false;
    let drawMoved = false;
    let drawHadStartOnDown = false;
    let drawDownXY = null;

    const resetTool = () => {
      drawingStartRef.current = null;
      activeToolRef.current = null;
      setActiveTool(null);
      drawingsPrimitiveRef.current?.setPreview(null);
    };

    const finishDrawing = (end) => {
      const tool = activeToolRef.current;
      const start = drawingStartRef.current;
      resetTool();
      if (!tool || !end) return;

      if (tool === 'hline') {
        setDrawings(prev => [...prev, { type: 'hline', price: end.price }]);
        return;
      }

      if (
        TWO_POINT_TOOLS.has(tool)
        && start
        && (end.time !== start.time || end.price !== start.price)
      ) {
        setDrawings(prev => [...prev, { type: tool, start, end }]);
      }
    };

    const cancelDrawingGesture = () => {
      drawPointerDown = false;
      drawMoved = false;
      drawHadStartOnDown = false;
      drawDownXY = null;
      resetTool();
    };

    const handleContextMenu = (e) => {
      if (!activeToolRef.current) return;
      e.preventDefault();
      e.stopPropagation();
      cancelDrawingGesture();
    };

    const handleMouseDown = (e) => {
      if (activeToolRef.current) {
        // Right/middle click cancels (incl. mid-drag). Only left starts/finishes.
        if (e.button !== 0) {
          e.preventDefault();
          cancelDrawingGesture();
          return;
        }
        const point = getChartPoint(e);
        if (!point) return;
        e.preventDefault();
        drawPointerDown = true;
        drawMoved = false;
        drawDownXY = getMousePoint(e);
        drawHadStartOnDown = Boolean(drawingStartRef.current);
        if (!drawingStartRef.current) drawingStartRef.current = point;
        return;
      }

      if (e.button !== 0) return;
      const exitField = e.target.closest?.('[data-preview-field]')?.dataset.previewField;
      const preview = previewDragContextRef.current?.orderPreview;
      if (exitField && preview) {
        e.preventDefault();
        e.stopPropagation();
        dragPreviewRef.current = { field: exitField };
        chart.applyOptions({ handleScroll: false });
        containerEl.classList.add('dragging-order-line');
        return;
      }
      const point = getMousePoint(e);
      const drawingIndex = drawingsPrimitiveRef.current?.drawingIndexAt(point.x, point.y) ?? -1;
      if (drawingIndex >= 0) {
        setSelectedDrawing(drawingIndex);
        e.preventDefault();
        return;
      }
      setSelectedDrawing(-1);

      if (!ibLinesPrimitiveRef.current) return;
      const hit = ibLinesPrimitiveRef.current.hitTest(point.x, point.y);
      const line = ibLinesPrimitiveRef.current.getLine(hit);
      if (line?.previewField && previewDragContextRef.current?.onPreviewPriceDrag) {
        e.preventDefault();
        dragPreviewRef.current = { field: line.previewField };
        chart.applyOptions({ handleScroll: false });
        containerEl.classList.add('dragging-order-line');
        return;
      }
      if (!line?.draggable || !line.order) return;

      e.preventDefault();
      const { stockSymbol: symbol, accountMode: account } = previewDragContextRef.current;
      dragOrderRef.current = { order: line.order, stockSymbol: symbol, accountMode: account };
      chart.applyOptions({ handleScroll: false });
      containerEl.classList.add('dragging-order-line');
    };

    const handleMouseUp = (e) => {
      const tool = activeToolRef.current;
      if (tool && (drawPointerDown || drawingStartRef.current)) {
        // Right/middle release must not commit a drag-in-progress shape
        if (e.button !== 0) {
          cancelDrawingGesture();
          return;
        }
        if (drawPointerDown && drawingStartRef.current) {
          drawPointerDown = false;
          if (tool === 'hline') {
            finishDrawing(getChartPoint(e));
            return;
          }
          // Second click, or drag past threshold → commit. Bare first click keeps start.
          if (drawHadStartOnDown || drawMoved) {
            finishDrawing(getChartPoint(e));
          }
          return;
        }
      }
      drawPointerDown = false;

      if (dragPreviewRef.current) {
        dragPreviewRef.current = null;
        chart.applyOptions({ handleScroll: !activeToolRef.current });
      }
      if (dragOrderRef.current) {
        const { order, ...grabbedIn } = dragOrderRef.current;
        const current = previewDragContextRef.current;
        chart.applyOptions({ handleScroll: !activeToolRef.current });
        if (grabbedIn.stockSymbol === current.stockSymbol && grabbedIn.accountMode === current.accountMode) {
          onOrderPriceDragRef.current?.(order, order.limitPrice);
        }
      }
      dragOrderRef.current = null;
      containerEl.classList.remove('dragging-order-line');
    };

    const handleMouseMove = (e) => {
      const tool = activeToolRef.current;
      if (tool && drawingsPrimitiveRef.current) {
        if (drawPointerDown && drawDownXY) {
          const cursor = getMousePoint(e);
          if (Math.hypot(cursor.x - drawDownXY.x, cursor.y - drawDownXY.y) > DRAW_MOVE_PX) {
            drawMoved = true;
          }
        }
        const end = getChartPoint(e);
        if (!end) return;

        if (tool === 'hline') {
          drawingsPrimitiveRef.current.setPreview({ type: 'hline', price: end.price });
          return;
        }

        if (drawingStartRef.current && TWO_POINT_TOOLS.has(tool)) {
          drawingsPrimitiveRef.current.setPreview({
            type: tool,
            start: drawingStartRef.current,
            end,
          });
        }
        return;
      }

      if (!ibLinesPrimitiveRef.current) return;
      const point = getMousePoint(e);

      if (dragPreviewRef.current) {
        const price = getPriceFromY(point.y);
        const context = previewDragContextRef.current;
        const preview = context?.orderPreview;
        if (price == null || price <= 0 || !preview || preview.symbol !== context.stockSymbol) return;
        const drag = dragPreviewRef.current;
        context.onPreviewPriceDrag?.({ symbol: preview.symbol, field: drag.field, price });
        return;
      }

      if (dragOrderRef.current) {
        const nextPrice = getPriceFromY(point.y);
        if (nextPrice == null) return;
        const dragged = dragOrderRef.current.order;
        const orderRef = dragged.id ?? dragged.permId ?? dragged.orderId;
        setSymbolOrders(prev => prev.map(order => {
          const candidateRef = order.id ?? order.permId ?? order.orderId;
          return candidateRef === orderRef ? { ...order, limitPrice: nextPrice } : order;
        }));
        dragOrderRef.current = { ...dragOrderRef.current, order: { ...dragged, limitPrice: nextPrice } };
        return;
      }

      const hit = ibLinesPrimitiveRef.current.hitTest(point.x, point.y);
      ibLinesPrimitiveRef.current.setHoveredIndex(hit >= 0 ? hit : null);
      const line = ibLinesPrimitiveRef.current.getLine(hit);
      containerEl.classList.toggle('hovering-order-line', Boolean(line?.draggable));
    };
    const handleExitKeyDown = (e) => {
      const field = e.target.dataset?.previewField;
      if (!field || !['ArrowUp', 'ArrowDown'].includes(e.key)) return;
      const context = previewDragContextRef.current;
      const preview = context?.orderPreview;
      if (!preview) return;
      e.preventDefault();
      const current = Number(preview[field]) || Number(preview.price);
      const price = Math.round((current + (e.key === 'ArrowUp' ? 0.01 : -0.01)) * 100) / 100;
      if (price > 0) context.onPreviewPriceDrag?.({ symbol: preview.symbol, field, price });
    };
    containerEl.addEventListener('keydown', handleExitKeyDown);
    containerEl.addEventListener('mousedown', handleMouseDown);
    containerEl.addEventListener('mousemove', handleMouseMove);
    // Capture: chart canvas may swallow bubble-phase contextmenu
    containerEl.addEventListener('contextmenu', handleContextMenu, true);
    window.addEventListener('mouseup', handleMouseUp);

    return () => {
      containerEl.removeEventListener('keydown', handleExitKeyDown);
      containerEl.removeEventListener('mousedown', handleMouseDown);
      containerEl.removeEventListener('mousemove', handleMouseMove);
      containerEl.removeEventListener('contextmenu', handleContextMenu, true);
      window.removeEventListener('mouseup', handleMouseUp);
      ro.disconnect();
      // Detaching markers requests a redraw; do it while the chart is alive.
      backtestMarkersRef.current?.detach?.();
      backtestMarkersRef.current = null;
      chart.remove();
      chartRef.current = null;
      candleSeriesRef.current  = null;
      volumeSeriesRef.current      = null;
      maSeriesRefs.current         = {};
      swingZonesPrimitiveRef.current = null;
      pricePatternPrimitiveRef.current = null;
      drawingsPrimitiveRef.current = null;
      vol20maSeriesRef.current = null;
      ibLinesPrimitiveRef.current = null;
      ibPriceLinesRef.current = [];
      renderedRef.current = null;
    };
  }, []); // only on mount/unmount

  // ── Backtest BUY/SELL markers ─────────────────────────────
  useEffect(() => {
    backtestMarkersRef.current?.setMarkers(backtestMarkers);
  }, [backtestMarkers]);

  // ── Feed data into series whenever stockData changes ─────
  useEffect(() => {
    const rendered = renderedRef.current;
    if (!candleSeriesRef.current || (shownCandles.length === 0 && !rendered)) return;

    const timeScale = chartRef.current.timeScale();
    // Bars are addressed by index, so a candle that is visible both before and
    // after says how far the view has to move to keep the same dates (and zoom,
    // and margins) in sight.
    const viewport = rendered?.context === chartContext ? timeScale.getVisibleLogicalRange() : null;
    const shift = viewport ? viewShift(rendered.candles, shownCandles, viewport) : null;

    feedingRef.current = true;
    candleSeriesRef.current.setData(shownCandles);
    volumeSeriesRef.current?.setData(slicePoints(volumeData, windowStart));
    for (const { key } of MA_CONFIG) {
      maSeriesRefs.current[key]?.setData(slicePoints(maData[key] ?? [], windowStart));
    }
    vol20maSeriesRef.current?.setData(slicePoints(vol20maData, windowStart));

    if (shownCandles.length === 0) {
      feedingRef.current = false;
      renderedRef.current = null;
      return;
    }
    if (shift !== null) {
      timeScale.setVisibleLogicalRange({ from: viewport.from + shift, to: viewport.to + shift });
    } else {
      timeScale.setVisibleRange(visibleRange);
    }
    feedingRef.current = false;
    renderedRef.current = { context: chartContext, candles: shownCandles };
  }, [shownCandles, windowStart, volumeData, maData, vol20maData, visibleRange, chartContext]);

  // ── Draw / update IB horizontal lines on candlestick series ──
  useEffect(() => {
    if (!ibLinesPrimitiveRef.current || !candleSeriesRef.current) return;

    const lines = [];

    if (ibPosition && typeof ibPosition.avgCost === 'number') {
      lines.push({
        price: ibPosition.avgCost,
        color: '#4488ff',
        lineWidth: 1,
        dashed: false,
        title: t('costQty', { qty: ibPosition.quantity }),
      });
    }

    for (const order of symbolOrders) {
      const price = order.limitPrice != null ? Number(order.limitPrice) : null;
      if (price == null || isNaN(price)) continue;
      const isBuy = order.action === 'BUY';
      const canModify = order.canModify !== false && Number(order.orderId) !== 0;
      lines.push({
        price,
        color: isBuy ? '#00e5c8' : '#ef5350',
        lineWidth: 1,
        dotted: true,
        draggable: canModify,
        order,
        title: `${t(order.action === 'BUY' ? 'buy' : 'sell')} ${order.quantity}`,
      });
    }

    if (orderPreview && orderPreview.symbol === stockSymbol) {
      const levels = [
        ['price', orderPreview.price, orderPreview.action === 'SELL' ? 'draftSell' : 'draftBuy', '#4488ff'],
        ['stopLossPrice', orderPreview.stopLossPrice, 'draftStopLoss', '#ef5350'],
        ['takeProfitPrice', orderPreview.takeProfitPrice, 'draftTakeProfit', '#00e5c8'],
      ];
      for (const [previewField, value, label, color] of levels) {
        const price = Number(value);
        if (!Number.isFinite(price) || price <= 0) continue;
        lines.push({ price, color, previewField, draggable: true, lineWidth: 1, dashed: true, title: t(label),
          exitLabels: { stopLossPrice: t('dragStopLoss'), takeProfitPrice: t('dragTakeProfit') },
          exitTitles: { stopLossPrice: t('takeStopLossControl'), takeProfitPrice: t('takeProfitControl') },
        });
      }
    }

    ibLinesPrimitiveRef.current.setLines(lines);

    for (const priceLine of ibPriceLinesRef.current) {
      candleSeriesRef.current.removePriceLine(priceLine);
    }

    ibPriceLinesRef.current = lines.map(line => candleSeriesRef.current.createPriceLine({
      price: line.price,
      color: line.color,
      lineWidth: 1,
      lineStyle: line.dotted ? LineStyle.Dotted : line.dashed ? LineStyle.Dashed : LineStyle.Solid,
      axisLabelVisible: true,
      title: '',
    }));
  }, [ibPosition, symbolOrders, orderPreview, stockSymbol, t]);

  // ── Sync MA visibility with series ───────────────────────
  useEffect(() => {
    for (const { key } of MA_CONFIG) {
      const series = maSeriesRefs.current[key];
      if (!series) continue;
      // Lightweight Charts v5: applyOptions with visible flag
      series.applyOptions({ visible: maVisibility[key] });
    }
  }, [maVisibility]);

  // ── Sync swing zones with primitive ──────────────────────
  useEffect(() => {
    if (!swingZonesPrimitiveRef.current) return;
    swingZonesPrimitiveRef.current.setZones(
      swingVisibility ? swingZones : []
    );
  }, [swingZones, swingVisibility]);

  useEffect(() => {
    if (!pricePatternPrimitiveRef.current) return;
    pricePatternPrimitiveRef.current.setLabelResolver(t);
    pricePatternPrimitiveRef.current.setPatterns(
      pricePatternVisibility ? pricePatterns : []
    );
  }, [pricePatterns, pricePatternVisibility, language, t]);

  // ── Sync Vol 20 MA visibility with series ─────────────────
  useEffect(() => {
    vol20maSeriesRef.current?.applyOptions({ visible: vol20maVisibility });
  }, [vol20maVisibility]);

  // ── MA toggle handler ────────────────────────────────────
  const handleMAToggle = useCallback((key) => {
    setMaVisibility(prev => ({ ...prev, [key]: !prev[key] }));
  }, [setMaVisibility]);

  // ── Click outside to close indicators dropdown ───────────
  useEffect(() => {
    if (!indicatorsOpen) return;
    const handleClick = (e) => {
      if (indicatorsRef.current && !indicatorsRef.current.contains(e.target)) {
        setIndicatorsOpen(false);
      }
    };
    document.addEventListener('mousedown', handleClick);
    return () => document.removeEventListener('mousedown', handleClick);
  }, [indicatorsOpen]);

  return (
    <div id="stock-chart-root">
      {/* ── Controls bar ── */}
      <div id="stock-chart-controls">
        {/* Left side */}
        <div id="stock-chart-controls-left">
          {/* Interval selector */}
          <div id="interval-selector">
            {intervals.map(iv => (
              <button
                key={iv.value}
                onClick={() => onIntervalChange(iv.value)}
                className={`interval-btn${currentInterval === iv.value ? ' active' : ''}`}
              >
                {iv.label}
              </button>
            ))}
          </div>

          <div id="drawing-toolbox" role="toolbar" aria-label={t('drawingTools')}>
            <button
              type="button"
              className={`draw-tool-btn${!activeTool ? ' active' : ''}`}
              aria-pressed={!activeTool}
              aria-label={t('drawCursor')}
              title={t('drawCursor')}
              onClick={() => selectTool(null)}
            >
              <svg aria-hidden="true" className="filled-icon" viewBox="0 0 24 24"><path d="M4 3l12 8-5 1 2 7-3 1-2-7-4 3z"/></svg>
            </button>
            <button
              type="button"
              className={`draw-tool-btn${activeTool === 'trendline' ? ' active' : ''}`}
              aria-pressed={activeTool === 'trendline'}
              aria-label={t('trendLine')}
              title={t('trendLine')}
              onClick={() => selectTool('trendline')}
            >
              <svg aria-hidden="true" viewBox="0 0 24 24"><line x1="4" y1="18" x2="20" y2="6"/><circle cx="4" cy="18" r="2"/><circle cx="20" cy="6" r="2"/></svg>
            </button>
            <button
              type="button"
              className={`draw-tool-btn${activeTool === 'hline' ? ' active' : ''}`}
              aria-pressed={activeTool === 'hline'}
              aria-label={t('horizontalLine')}
              title={t('horizontalLine')}
              onClick={() => selectTool('hline')}
            >
              <svg aria-hidden="true" viewBox="0 0 24 24"><line x1="2" y1="12" x2="22" y2="12"/></svg>
            </button>
            <button
              type="button"
              className={`draw-tool-btn${activeTool === 'ray' ? ' active' : ''}`}
              aria-pressed={activeTool === 'ray'}
              aria-label={t('ray')}
              title={t('ray')}
              onClick={() => selectTool('ray')}
            >
              <svg aria-hidden="true" viewBox="0 0 24 24"><line x1="4" y1="18" x2="14" y2="8"/><polyline points="14,8 20,5 17,11"/><circle cx="4" cy="18" r="2"/></svg>
            </button>
            <button
              type="button"
              className={`draw-tool-btn${activeTool === 'rect' ? ' active' : ''}`}
              aria-pressed={activeTool === 'rect'}
              aria-label={t('rectangle')}
              title={t('rectangle')}
              onClick={() => selectTool('rect')}
            >
              <svg aria-hidden="true" viewBox="0 0 24 24"><rect x="4" y="6" width="16" height="12" rx="1"/></svg>
            </button>
            <button
              type="button"
              className={`draw-tool-btn${activeTool === 'pricerange' ? ' active' : ''}`}
              aria-pressed={activeTool === 'pricerange'}
              aria-label={t('priceRange')}
              title={t('priceRange')}
              onClick={() => selectTool('pricerange')}
            >
              <svg aria-hidden="true" viewBox="0 0 24 24">
                <line x1="6" y1="5" x2="18" y2="5"/>
                <line x1="6" y1="19" x2="18" y2="19"/>
                <line x1="12" y1="5" x2="12" y2="19"/>
                <polyline points="9,8 12,5 15,8"/>
                <polyline points="9,16 12,19 15,16"/>
              </svg>
            </button>
            <span className="toolbox-divider" aria-hidden="true" />
            <button
              type="button"
              className="draw-tool-btn danger"
              aria-label={t('clearDrawings')}
              title={t('clearDrawings')}
              onClick={() => {
                setDrawings([]);
                setSelectedDrawing(-1);
                drawingStartRef.current = null;
                drawingsPrimitiveRef.current?.setPreview(null);
              }}
            >
              <svg aria-hidden="true" viewBox="0 0 24 24"><polyline points="3,6 5,6 21,6"/><path d="M8 6V4h8v2"/><path d="M19 6l-1 14H6L5 6"/></svg>
            </button>
          </div>

          {/* AI Recommendation */}
          {aiPrediction && (
            <div
              id="ai-recommendation"
              className={
                aiPrediction.status === 'success'
                  ? aiPrediction.recommendation === 'BUY' ? 'ai-buy' : 'ai-sell'
                  : 'ai-warning'
              }
            >
              <span id="ai-recommendation-label">{t('ai')}</span>
              {aiPrediction.status === 'success' ? (
                <>
                  <span
                    id="ai-recommendation-action"
                    className={aiPrediction.recommendation === 'BUY' ? 'buy' : 'sell'}
                  >
                    {aiPrediction.recommendation}
                  </span>
                  <span id="ai-recommendation-confidence">
                    ({aiPrediction.confidence}% {t('confidence')})
                  </span>
                </>
              ) : (
                <span id="ai-recommendation-unavailable">
                  {aiPrediction.status === 'insufficient_data'
                    ? t('insufficientData')
                    : aiPrediction.status === 'prediction_error'
                    ? t('predictionFailed')
                    : t('aiUnavailable')}
                </span>
              )}
            </div>
          )}

          <button
            id="trade-btn"
            onClick={onTradeClick}
            disabled={!tradingEnabled}
            title={tradingEnabled ? t('trade') : accountMode === 'paper' ? t('paperTradingUnavailable') : t('ibNotConnected')}
          >
            {t('trade')}
          </button>

          <button
            id="watchlist-add-btn"
            onClick={handleAddToWatchlist}
            disabled={watchlistAdded}
            title={t('addToWatchlist')}
          >
            {watchlistAdded ? (
              <>
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <polyline points="20 6 9 17 4 12"/>
                </svg>
                {t('added')}
              </>
            ) : (
              <>
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M12 2L3 7v6c0 5.55 3.84 10.74 9 12 5.16-1.26 9-6.45 9-12V7l-9-5z"/>
                  <line x1="12" y1="8" x2="12" y2="16"/>
                  <line x1="8" y1="12" x2="16" y2="12"/>
                </svg>
                {t('watchlist')}
              </>
            )}
          </button>
        </div>

        {/* Right side — Indicators toolbox dropdown */}
        <div id="indicators-dropdown" ref={indicatorsRef}>
          <button
            id="indicators-dropdown-btn"
            onClick={() => setIndicatorsOpen(prev => !prev)}
            aria-expanded={indicatorsOpen}
            aria-haspopup="true"
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M12 20V10M18 20V4M6 20v-4"/>
            </svg>
            {t('indicators')}
            <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" style={{ transform: indicatorsOpen ? 'rotate(180deg)' : 'none', transition: 'transform 0.2s' }}>
              <polyline points="6 9 12 15 18 9"/>
            </svg>
          </button>

          {indicatorsOpen && (
            <div id="indicators-dropdown-panel">
              <div id="indicators-dropdown-header">
                <span id="indicators-dropdown-title">{t('technicalIndicators')}</span>
              </div>

              <div id="indicators-dropdown-section">
                <span id="indicators-dropdown-section-label">{t('movingAverages')}</span>
                {MA_CONFIG.map(({ key, label, color }) => (
                  <label key={key} className="indicator-checkbox-label">
                    <input
                      type="checkbox"
                      checked={maVisibility[key]}
                      onChange={() => handleMAToggle(key)}
                    />
                    <span className="indicator-checkbox-color" style={{ backgroundColor: color }} />
                    <span className="indicator-checkbox-text">{label}</span>
                  </label>
                ))}
              </div>

              <div className="indicators-dropdown-divider" />

              <div id="indicators-dropdown-section">
                <span id="indicators-dropdown-section-label">{t('volume')}</span>
                {VOL_MA_CONFIG.map(({ key, color }) => (
                  <label key={key} className="indicator-checkbox-label">
                    <input
                      type="checkbox"
                      checked={vol20maVisibility}
                      onChange={() => setVol20maVisibility(prev => !prev)}
                    />
                    <span className="indicator-checkbox-color" style={{ backgroundColor: color }} />
                    <span className="indicator-checkbox-text">{t('vol20MA')}</span>
                  </label>
                ))}
              </div>

              <div className="indicators-dropdown-divider" />

              <div id="indicators-dropdown-section">
                <span id="indicators-dropdown-section-label">{t('patterns')}</span>
                <label className="indicator-checkbox-label">
                  <input
                    type="checkbox"
                    checked={swingVisibility}
                    onChange={() => setSwingVisibility(prev => !prev)}
                  />
                  <span className="indicator-checkbox-color" style={{ backgroundColor: '#f0b429' }} />
                  <span className="indicator-checkbox-text">{t('recentVolatility')}</span>
                </label>
                <label className="indicator-checkbox-label">
                  <input
                    type="checkbox"
                    checked={pricePatternVisibility}
                    onChange={() => setPricePatternVisibility(prev => !prev)}
                  />
                  <span className="indicator-checkbox-color" style={{ background: 'linear-gradient(90deg, #26a69a 50%, #ef5350 50%)' }} />
                  <span className="indicator-checkbox-text">{t('pricePattern')}</span>
                </label>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* ── Chart canvas ── */}
      <div id="stock-chart-canvas-wrapper">
        <div
          ref={containerRef}
          id="lw-chart-container"
          className={activeTool ? 'drawing-active' : ''}
        />
        {loading && (
          <div className="chart-loading-overlay" role="status">{t('loadingMarketData')}</div>
        )}
      </div>

    </div>
  );
}

export default StockChart;
