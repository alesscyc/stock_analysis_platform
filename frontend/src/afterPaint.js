/**
 * Run once the frame React just committed has been painted, or right away in a
 * hidden window, which paints nothing. Returns a cancel function.
 */
export function afterPaint(callback) {
  let timer
  if (document.hidden) {
    timer = setTimeout(callback)
    return () => clearTimeout(timer)
  }
  const frame = requestAnimationFrame(() => { timer = setTimeout(callback) })
  return () => {
    cancelAnimationFrame(frame)
    clearTimeout(timer)
  }
}

/** Run when the browser has nothing better to do, at the latest after `timeout` ms. */
export function whenIdle(callback, timeout = 1000) {
  if (typeof requestIdleCallback !== 'function') {
    const timer = setTimeout(callback)
    return () => clearTimeout(timer)
  }
  const handle = requestIdleCallback(callback, { timeout })
  return () => cancelIdleCallback(handle)
}
