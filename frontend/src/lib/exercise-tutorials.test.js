// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

beforeEach(() => {
  vi.resetModules()
  vi.stubEnv('VITE_MOBILE', '1')
  vi.stubEnv('VITE_BUDBOOST_ACCOUNT', '1')
  vi.stubEnv('VITE_BUDBOOST_CATALOGUE_MEDIA', 'wger')
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

const manifest = 'https://budboost.com.br/budboost-exercises/tutorials-v1.json'
const fetchWith = data => vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => data }))

describe('official exercise tutorial catalogue', () => {
  it('reads the public list once for several sheets and resolves new or replaced clips', async () => {
    fetchWith({ '0025': '0025-new-tutorial', '0274': '0274-crunch-floor-v2', '0405': '0405-seated-dumbbell-press' })
    const { refreshTutorials, tutorialMedia } = await import('./exercise-tutorials.js')
    expect(tutorialMedia('0274')).toBe('/budboost-exercises/0274-crunch-floor')

    const [first, second] = await Promise.all([refreshTutorials(), refreshTutorials()])
    expect(first).toBe(second)
    expect(fetch).toHaveBeenCalledExactlyOnceWith(manifest, expect.objectContaining({ credentials: 'omit', redirect: 'error' }))
    expect(tutorialMedia('0025')).toBe('https://budboost.com.br/budboost-exercises/0025-new-tutorial')
    expect(tutorialMedia('0274')).toBe('https://budboost.com.br/budboost-exercises/0274-crunch-floor-v2')
    expect(tutorialMedia('0405')).toBe('/budboost-exercises/0405-seated-dumbbell-press')
  })

  it('keeps the bundled clips offline and respects removal from a valid published list', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('fetch', vi.fn().mockRejectedValueOnce(new TypeError('offline'))
      .mockResolvedValue({ ok: true, json: async () => ({}) }))
    const { refreshTutorials, tutorialMedia } = await import('./exercise-tutorials.js')
    expect(await refreshTutorials()).toBeNull()
    expect(tutorialMedia('0274')).toBe('/budboost-exercises/0274-crunch-floor')

    vi.advanceTimersByTime(5 * 60_000)
    expect(await refreshTutorials()).toEqual({})
    expect(tutorialMedia('0274')).toBeNull()
  })

  it.each(['https://example.test/0274-replacement', '0274-../clip', '0405-mismatched-id'])('rejects an invalid stem %s', async stem => {
    fetchWith({ '0274': stem })
    const { refreshTutorials, tutorialMedia } = await import('./exercise-tutorials.js')
    expect(await refreshTutorials()).toBeNull()
    expect(tutorialMedia('0274')).toBe('/budboost-exercises/0274-crunch-floor')
  })

  it('never calls the server from a build without catalogue media', async () => {
    vi.stubEnv('VITE_BUDBOOST_CATALOGUE_MEDIA', '0')
    vi.stubGlobal('fetch', vi.fn())
    const { refreshTutorials } = await import('./exercise-tutorials.js')
    expect(await refreshTutorials()).toBeNull()
    expect(fetch).not.toHaveBeenCalled()
  })
})
