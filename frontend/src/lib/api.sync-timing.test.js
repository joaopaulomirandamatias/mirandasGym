// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'

const android = vi.hoisted(() => ({ active: false, request: vi.fn() }))
vi.mock('@capacitor/core', () => ({
  Capacitor: { isNativePlatform: () => android.active, getPlatform: () => android.active ? 'android' : 'web' },
  CapacitorHttp: { request: android.request },
  registerPlugin: () => ({}),
}))

import { _viaNativeForTests, api, setAccessHeaders, setRemoteAuth } from './api.js'

const TIMING = 'X-BudBoost-Sync-Timing'
const RECEIPT = 'X-BudBoost-Sync-Receipt'
const receipt = 'Aa0_-1234567890123456789'
const timed = (data, status = 200, value = receipt) => Response.json(data, { status, headers: { [RECEIPT]: value } })
const config = enabled => Response.json(enabled ? { sync_timing: true } : {})
const data = { state: { workouts: [] }, rev: 3 }
const deferred = () => {
  let resolve
  const promise = new Promise(done => { resolve = done })
  return { promise, resolve }
}

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  android.active = false
  android.request.mockReset()
  _viaNativeForTests.clear()
  setRemoteAuth('https://reset.example', 'fixture')
  setRemoteAuth('', null)
  setAccessHeaders({}, '')
  history.replaceState(null, '', '/')
})

describe('sync latency measured by the device', () => {
  it('includes reading the JSON and reports only the opaque receipt and rounded time to the same web base', async () => {
    history.replaceState(null, '', '/treino/')
    let now = 100
    vi.stubGlobal('performance', { now: () => now })
    const report = deferred()
    const fetch = vi.fn(async url => {
      if (url.endsWith('/config')) return config(true)
      if (url.endsWith('/sync-metrics')) return report.promise
      now = 121
      const r = timed(data)
      const json = r.json.bind(r)
      r.json = async () => { const value = await json(); now = 147.6; return value }
      return r
    })
    vi.stubGlobal('fetch', fetch)
    await api('/api/config')
    await expect(api('/api/data', { credentials: 'same-origin' })).resolves.toEqual(data)
    // The server has not answered the report, but the workout document is already available.
    expect(fetch.mock.calls[1][0]).toBe('/treino/api/data')
    expect(fetch.mock.calls[1][1].headers[TIMING]).toBe('1')
    const [url, init] = fetch.mock.calls[2]
    expect(url).toBe('/treino/api/data/sync-metrics')
    expect(init).toMatchObject({ method: 'POST', credentials: 'same-origin', redirect: 'error', headers: { 'Content-Type': 'application/json' } })
    expect(init.headers).not.toHaveProperty(TIMING)
    expect(JSON.parse(init.body)).toEqual({ receipt, ms: 48 })
    report.resolve(new Response(null, { status: 204 }))
  })

  it('uses no timing header for old servers, revision probes, query paths or other methods', async () => {
    const fetch = vi.fn(async () => timed(data))
    vi.stubGlobal('fetch', fetch)
    await api('/api/data')
    await api('/api/config')
    await api('/api/data', { method: 'PUT', body: '{}' })
    fetch.mockResolvedValueOnce(config(true))
    await api('/api/config')
    await api('/api/data/rev')
    await api('/api/data?rev=1')
    await api('/api/data', { method: 'POST', body: '{}' })
    expect(fetch).toHaveBeenCalledTimes(7)
    for (const [, init] of fetch.mock.calls) expect(init.headers).not.toHaveProperty(TIMING)
  })

  it('ignores wrong receipts, incomplete data, HTTP failures and redirects', async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(config(true))
      .mockResolvedValueOnce(timed({ ...data, rev: '3' }))
      .mockResolvedValueOnce(timed({ ...data, rev: -1 }))
      .mockResolvedValueOnce(timed({ ...data, state: null }))
      .mockResolvedValueOnce(timed({ ...data, state: [] }))
      .mockResolvedValueOnce(timed({ ...data, ok: false }))
      .mockResolvedValueOnce(timed(data, 200, '../bad-receipt'))
      .mockResolvedValueOnce(timed({ ...data, error: 'conflict' }, 409))
      .mockResolvedValueOnce(timed({ ...data, error: 'invalid gzip' }, 400))
      .mockResolvedValueOnce(Object.assign({ ok: true, redirected: true, json: async () => data }, { headers: new Headers({ [RECEIPT]: receipt }) }))
    vi.stubGlobal('fetch', fetch)
    await api('/api/config')
    for (let i = 0; i < 4; i++) await api('/api/data')
    await api('/api/data', { method: 'PUT', body: '{}' })
    await api('/api/data')
    await expect(api('/api/data', { method: 'PUT', body: '{}' })).rejects.toMatchObject({ status: 409 })
    await expect(api('/api/data', { method: 'PUT', body: '{}' })).rejects.toMatchObject({ status: 400 })
    await api('/api/data')
    expect(fetch).toHaveBeenCalledTimes(10)
    expect(fetch.mock.calls.some(([url]) => url.endsWith('/sync-metrics'))).toBe(false)
  })

  it('reports an accepted plain retry without counting the rejected gzip request', async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(config(true))
      .mockResolvedValueOnce(timed({ error: 'invalid gzip' }, 415))
      .mockResolvedValueOnce(timed({ ok: true, rev: 4 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
    vi.stubGlobal('fetch', fetch)
    const body = JSON.stringify({ state: { workouts: [] }, baseRev: 3 })
    await api('/api/config')
    await expect(api('/api/data', { method: 'PUT', gzip: true, body })).rejects.toMatchObject({ status: 415 })
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(fetch.mock.calls[1][1].headers['Content-Encoding']).toBe('gzip')
    await expect(api('/api/data', { method: 'PUT', body })).resolves.toEqual({ ok: true, rev: 4 })
    expect(fetch).toHaveBeenCalledTimes(4)
    expect(fetch.mock.calls[2][1].body).toBe(body)
    expect(fetch.mock.calls[3][1].headers).not.toHaveProperty('Content-Encoding')
    expect(JSON.parse(fetch.mock.calls[3][1].body)).toEqual({ receipt, ms: expect.any(Number) })
  })

  it('discards late results after the data request times out', async () => {
    vi.useFakeTimers()
    const stale = deferred()
    const fetch = vi.fn().mockResolvedValueOnce(config(true)).mockReturnValueOnce(stale.promise)
    vi.stubGlobal('fetch', fetch)
    await api('/api/config')
    const p = expect(api('/api/data', { timeout: 20 })).rejects.toMatchObject({ code: 'timeout' })
    await vi.advanceTimersByTimeAsync(20)
    await p
    stale.resolve(timed(data))
    await vi.advanceTimersByTimeAsync(0)
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it('discards config and data from a prior pairing, including switching away and back', async () => {
    const a = 'https://first.example/tes'
    const b = 'https://second.example/run'
    const staleConfig = deferred()
    const staleData = deferred()
    const fetch = vi.fn()
      .mockReturnValueOnce(staleConfig.promise)
      .mockResolvedValueOnce(timed(data))
      .mockResolvedValueOnce(config(true))
      .mockReturnValueOnce(staleData.promise)
    vi.stubGlobal('fetch', fetch)
    setRemoteAuth(a, 'A')
    const setup = api('/api/config')
    setRemoteAuth(b, 'B')
    staleConfig.resolve(config(true))
    await setup
    await api('/api/data')
    expect(fetch.mock.calls[1][0]).toBe(b + '/api/data')
    expect(fetch.mock.calls[1][1].headers).not.toHaveProperty(TIMING)
    await api('/api/config')
    const pull = api('/api/data')
    expect(fetch.mock.calls[3][1].headers[TIMING]).toBe('1')
    setRemoteAuth(a, 'A')
    setRemoteAuth(b, 'B')
    staleData.resolve(timed(data))
    await expect(pull).resolves.toEqual(data)
    expect(fetch).toHaveBeenCalledTimes(4)
  })

  it('reads the receipt through the Android fallback and submits with the same pairing and access credentials', async () => {
    android.active = true
    const base = 'https://android.example/gym'
    const access = { 'CF-Access-Client-Id': 'ID', 'CF-Access-Client-Secret': 'fixture' }
    setRemoteAuth(base, 'TOKEN')
    setAccessHeaders(access, 'https://android.example')
    const fetch = vi.fn().mockResolvedValueOnce(config(true)).mockRejectedValueOnce(new TypeError('Failed to fetch'))
    vi.stubGlobal('fetch', fetch)
    android.request.mockImplementation(async ({ method, url }) => ({ status: 200, url,
      data: method === 'GET' ? data : { ok: true }, headers: method === 'GET' ? { [RECEIPT.toUpperCase()]: receipt } : {} }))
    await api('/api/config')
    await expect(api('/api/data')).resolves.toEqual(data)
    await vi.waitFor(() => expect(android.request).toHaveBeenCalledTimes(2))
    expect(android.request.mock.calls[0][0]).toMatchObject({ method: 'GET', url: base + '/api/data',
      headers: { [TIMING]: '1', Authorization: 'Bearer TOKEN', ...access } })
    const report = android.request.mock.calls[1][0]
    expect(report).toMatchObject({ method: 'POST', url: base + '/api/data/sync-metrics',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer TOKEN', ...access }, data: { receipt, ms: expect.any(Number) } })
    expect(report.headers).not.toHaveProperty(TIMING)
    expect(fetch).toHaveBeenCalledTimes(2)
  })
})
