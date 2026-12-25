import { afterEach, expect, it, vi } from 'vitest'
import { afterPaint } from './afterPaint'

afterEach(() => vi.restoreAllMocks())

it('does not wait for a frame that a hidden window will never get', async () => {
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
  vi.spyOn(globalThis, 'requestAnimationFrame').mockReturnValue(1)
  const callback = vi.fn()
  afterPaint(callback)
  afterPaint(() => { throw new Error('cancelled') })()
  await vi.waitFor(() => expect(callback).toHaveBeenCalledOnce())
})
