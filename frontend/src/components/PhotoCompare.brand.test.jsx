// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { BUD_BRANDING } from '../lib/brand.js'
import { saveImage, shareImage } from '../lib/share-image.js'
import PhotoCompare from './PhotoCompare.jsx'

globalThis.IS_REACT_ACT_ENVIRONMENT = true

const { fillText, png } = vi.hoisted(() => ({ fillText: vi.fn(), png: new Blob([], { type: 'image/png' }) }))

vi.mock('./CustomMedia.jsx', () => ({ useMediaUrl: () => ({ url: 'blob:photo-preview' }) }))
vi.mock('../lib/share-image.js', () => ({
  makeCanvas: () => {
    const noop = () => {}
    return { canvas: {}, ctx: {
      fillText, measureText: () => ({ width: 10 }), save: noop, restore: noop,
      beginPath: noop, moveTo: noop, arcTo: noop, closePath: noop,
      clip: noop, rect: noop, fill: noop, fillRect: noop, drawImage: noop,
    } }
  },
  toPng: async () => png,
  shareImage: vi.fn(),
  saveImage: vi.fn(),
}))

let host, root
beforeEach(() => {
  vi.clearAllMocks()
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(360)
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(480)
  vi.stubGlobal('Image', class {
    naturalWidth = 300
    naturalHeight = 400
    set src(url) { queueMicrotask(() => this.onload()) }
  })
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it.each([
  ['Share as image', shareImage],
  ['Save image', saveImage],
])('brands the comparison and file name for %s', async (button, transfer) => {
  const photos = ['2026-12-03', '2026-12-10'].map(d => ({ key: d, d, m: { width: 300, height: 400 } }))
  const toast = vi.fn()
  await act(() => root.render(<PhotoCompare photos={photos} toast={toast} />))
  await act(async () => {
    host.querySelector(`button[aria-label="${button}"]`).click()
    await vi.dynamicImportSettled()
  })
  const name = BUD_BRANDING ? 'BudBoost' : 'openGym'
  expect(transfer).toHaveBeenCalledExactlyOnceWith(png, `${name.toLowerCase()}-progress-2026-12-03-2026-12-10.png`, 'Progress photos', toast)
  expect(fillText.mock.calls.map(([label]) => label)).toContain(name)
})
