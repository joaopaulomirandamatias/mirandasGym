// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest'
import { prepareChallengePhoto } from './challenge-photo.js'

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it('rasteriza sem metadados, mantendo as proporções dentro dos limites de pixels e bytes', async () => {
  vi.stubGlobal('Image', class {
    naturalWidth = 4000
    naturalHeight = 2000
    set src(_url) { queueMicrotask(() => this.onload()) }
  })
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:arquivo')
  const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
  const drawImage = vi.fn()
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage })
  const output = vi.spyOn(HTMLCanvasElement.prototype, 'toBlob')
    .mockImplementationOnce(callback => callback(new Blob(['grande demais'], { type: 'image/png' })))
    .mockImplementationOnce(callback => callback(new Blob(['png'], { type: 'image/png' })))
  const file = new File(['imagem'], 'original.jpg', { type: 'image/jpeg' })
  expect(await prepareChallengePhoto(file, { maxDimension: 1024, photoBytes: 4 })).toBe('cG5n')
  expect(drawImage.mock.calls.map(call => call.slice(3))).toEqual([[1024, 512], [768, 384]])
  expect(output.mock.calls.map(([, type]) => type)).toEqual(['image/png', 'image/png'])
  expect(revoke).toHaveBeenCalledWith('blob:arquivo')
})
