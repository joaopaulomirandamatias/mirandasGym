// @vitest-environment node
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { describe, expect, it } from 'vitest'

// Run the same standalone script shipped to browsers with deterministic MoveNet rows.
// These tests don't need to download WebAssembly or the model in CI.
async function worker() {
  const rows = new Float32Array(56 * 6)
  const self = { location: { href: 'https://app.invalid/buddy-video/worker.js' } }
  const messages = []
  self.postMessage = message => messages.push(message)
  const tf = {
    wasm: { setWasmPaths() {} }, setBackend() {}, ready() {},
    loadGraphModel: () => ({ execute: () => ({ dataSync: () => rows }) }),
    tidy: fn => fn(), expandDims: input => input, browser: { fromPixels: pixels => pixels },
  }
  const code = readFileSync('public/buddy-video/worker.js', 'utf8')
  await runInNewContext(code, { self, URL, tf, importScripts() {} })
  expect(messages.splice(0)).toEqual(['ready'])
  const detect = reportMultiple => {
    self.onmessage({ data: { pixels: { width: 160, height: 256 }, width: 144, height: 256, reportMultiple } })
    expect(messages).toHaveLength(1)
    return messages.pop()
  }
  return { rows, detect }
}

describe('Buddy · frame detector protocol', () => {
  it('distinguishes a missing pose from multiple people without returning their points', async () => {
    const { rows, detect } = await worker()
    expect(detect(true)).toBeNull()
    rows[55] = 0.25
    rows[5 * 56 + 55] = 0.9
    expect(detect(true)).toBe('multiple')
    expect(detect(undefined)).toBeNull() // A browser tab still using the previous player.
    rows[55] = 0.24
    expect(Array.isArray(detect(true))).toBe(true)
  })

  it('takes only the requested points from the single detected pose and accounts for padding', async () => {
    const { rows, detect } = await worker()
    const index = 2 * 56
    rows[index + 55] = 0.6
    rows.set([0.5, 0.45, 0.8], index + 5 * 3)
    const points = detect(true)
    expect(Object.keys(points)).toEqual(['0', '5', '6', '7', '8', '9', '10', '11', '12'])
    expect(points[5].x).toBeCloseTo(0.5)
    expect(points[5].y).toBe(0.5)
    expect(points[5].score).toBeCloseTo(0.8)
  })
})
