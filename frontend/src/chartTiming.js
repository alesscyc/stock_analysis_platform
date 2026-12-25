/**
 * Time a chart phase as a User Timing measure (`chart-load`, `interval-switch`,
 * `backfill`), visible in DevTools and via performance.getEntriesByType('measure').
 * Call the returned function once the result has been painted.
 */
export function startChartTiming(name) {
  const start = performance.now()
  return detail => performance.measure?.(name, { start, end: performance.now(), detail })
}
