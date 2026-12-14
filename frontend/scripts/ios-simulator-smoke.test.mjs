import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'

const smoke = fileURLToPath(new URL('./ios-simulator-smoke.sh', import.meta.url))
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0ioAAAAASUVORK5CYII='
const mock = String.raw`#!${process.execPath}
const { appendFileSync, existsSync, readFileSync, symlinkSync, writeFileSync } = require('node:fs')
const { basename } = require('node:path')
const { spawnSync } = require('node:child_process')
const args = process.argv.slice(2)
const tool = basename(process.argv[1])
const trace = process.env.SMOKE_TRACE
const plan = JSON.parse(process.env.SMOKE_PLAN)
const png = Buffer.from(${JSON.stringify(png)}, 'base64')
function next(kind) {
  const seen = existsSync(trace) ? readFileSync(trace, 'utf8').split('\n').filter(line => line.startsWith(kind + ':')).length : 0
  return plan[kind]?.[seen] || plan[kind]?.at(-1) || 'ok'
}
function record(kind, outcome) { appendFileSync(trace, kind + ':' + outcome + '\n') }
function hang() { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0) }

if (tool === 'node') {
  // Exercise the real timeout wrapper without waiting for the hanging tool.
  const operation = args[3] === 'xcrun' ? args[5] : null
  const kind = operation === 'launch' ? 'launch' : operation === 'io' ? 'capture' :
    args[3]?.endsWith('/check-entry') ? 'ocr' : null
  if (kind && next(kind) === 'timeout') args[2] = '0.75'
  process.exit(spawnSync(process.env.SMOKE_REAL_NODE, args, { stdio: 'inherit' }).status ?? 1)
}
if (tool === 'uname') console.log('x86_64')
if (tool === 'swiftc') symlinkSync(process.env.SMOKE_MOCK, args.at(-1))
if (tool === 'xcrun') {
  const operation = args[1]
  if (operation === 'list') console.log(JSON.stringify({ runtimes: [{
    identifier: 'com.apple.CoreSimulator.SimRuntime.iOS-26-2', version: '26.2', name: 'iOS 26.2',
    supportedArchitectures: ['x86_64'], isAvailable: true
  }] }))
  if (operation === 'create') console.log('qa-device')
  if (operation === 'spawn') console.log('probe-installed\ndebug content outside the probe\nroot-rendered\nroot-rendered')
  if (operation === 'launch' && plan.launch) {
    const outcome = next('launch')
    record('launch', outcome)
    if (outcome === 'timeout') hang()
    if (outcome === 'error') process.exit(3)
  }
  if (operation === 'io') {
    const outcome = next('capture')
    record('capture', outcome)
    writeFileSync(args.at(-1), outcome === 'ok' ? png : png.subarray(0, 36))
    if (outcome === 'timeout') hang()
  }
}
if (tool === 'check-entry') {
  if (!readFileSync(args[0]).equals(png)) throw new Error('OCR received an incomplete capture')
  const outcome = next('ocr')
  record('ocr', outcome)
  if (outcome === 'timeout') hang()
  if (outcome === 'no-match') process.exit(1)
  console.log('iOS Simulator rendered the Portuguese BudBoost sign-in screen.')
}
`

function fixture(plan, { previousScreenshot = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'budboost-simulator-smoke-'))
  try {
    const bin = join(dir, 'bin')
    const app = join(dir, 'ios/build/Build/Products/Release-iphonesimulator/BudBoost.app')
    const evidence = join(dir, 'ios/build/simulator-smoke')
    const trace = join(dir, 'trace')
    const tool = join(bin, 'mock.cjs')
    mkdirSync(bin)
    mkdirSync(join(app, 'public'), { recursive: true })
    writeFileSync(join(app, 'Info.plist'), 'plist')
    writeFileSync(join(app, 'public/index.html'), '<title>BudBoost</title>')
    writeFileSync(tool, mock, { mode: 0o700 })
    for (const command of ['node', 'uname', 'xcodebuild', 'xcrun', 'swiftc', 'sleep']) symlinkSync(tool, join(bin, command))
    if (previousScreenshot) {
      mkdirSync(evidence)
      writeFileSync(join(evidence, 'entry.png'), Buffer.from(png, 'base64'))
    }
    const result = spawnSync('bash', [smoke], {
      cwd: dir, timeout: 25_000, encoding: 'utf8', env: {
        ...process.env, PATH: bin + ':' + process.env.PATH, SMOKE_PLAN: JSON.stringify(plan), SMOKE_TRACE: trace,
        SMOKE_REAL_NODE: process.execPath, SMOKE_MOCK: tool
      }
    })
    if (result.error) throw result.error
    const picture = join(evidence, 'entry.png')
    return { ...result, calls: readFileSync(trace, 'utf8').trim().split('\n'),
      screenshot: existsSync(picture) ? readFileSync(picture).toString('base64') : null,
      startup: readFileSync(join(evidence, 'entry-startup.log'), 'utf8') }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

it('retries Vision on the same screenshot immediately after a real process timeout', () => {
  const result = fixture({ ocr: ['timeout', 'ok'] })
  expect(result.status, result.stderr).toBe(0)
  expect(result.calls).toEqual(['capture:ok', 'ocr:timeout', 'ocr:ok'])
  expect(result.stdout).toContain('Retrying OCR on the same complete screenshot.')
  expect(result.stdout).toContain('Sign-in verified')
  expect(result.stderr).not.toContain('Startup stage:')
  expect(result.screenshot).toBe(png)
}, 30_000)

it('retains the last complete PNG when OCR and the next capture both time out', () => {
  const result = fixture({ capture: ['ok', 'timeout'], ocr: ['timeout', 'timeout', 'ok'] })
  expect(result.status, result.stderr).toBe(0)
  expect(result.calls).toEqual(['capture:ok', 'ocr:timeout', 'ocr:timeout', 'capture:timeout', 'ocr:ok'])
  expect(result.stdout).toContain('Screenshot attempt 2 exited 124.')
  expect(result.screenshot).toBe(png)
}, 30_000)

it('keeps the complete screenshot and fails after twelve tries when the sign-in never matches', () => {
  const result = fixture({ capture: ['ok', 'invalid'], ocr: ['no-match'] })
  expect(result.status, result.stderr).toBe(1)
  expect(result.calls.filter(call => call.startsWith('capture:'))).toHaveLength(12)
  expect(result.calls.filter(call => call.startsWith('ocr:'))).toEqual(['ocr:no-match'])
  expect(result.stderr).toContain('11 capture failures, 0 OCR timeouts, 0 OCR errors, 1 screenshots without all expected text')
  expect(result.stderr).toContain('Last complete screenshot:')
  expect(result.stderr.match(/^Startup stage: .*$/gm)).toEqual(['Startup stage: probe-installed', 'Startup stage: root-rendered'])
  expect(result.stderr).not.toContain('debug content outside the probe')
  expect(result.startup).toContain('root-rendered')
  expect(result.screenshot).toBe(png)
}, 30_000)

it('never verifies a screenshot that predates the current simulator run', () => {
  const result = fixture({ capture: ['invalid'] }, { previousScreenshot: true })
  expect(result.status, result.stderr).toBe(1)
  expect(result.calls).toEqual(Array(12).fill('capture:invalid'))
  expect(result.screenshot).toBeNull()
}, 30_000)

it('retries an unacknowledged launch and verifies a new screenshot', () => {
  const result = fixture({ launch: ['timeout', 'ok'] })
  expect(result.status, result.stderr).toBe(0)
  expect(result.calls).toEqual(['launch:timeout', 'launch:ok', 'capture:ok', 'ocr:ok'])
  expect(result.screenshot).toBe(png)
}, 30_000)

it('requires fresh visible sign-in evidence even if both launch attempts time out', () => {
  const result = fixture({ launch: ['timeout'], capture: ['invalid'] }, { previousScreenshot: true })
  expect(result.status, result.stderr).toBe(1)
  expect(result.calls.slice(0, 3)).toEqual(['launch:timeout', 'launch:timeout', 'capture:invalid'])
  expect(result.screenshot).toBeNull()
}, 30_000)

it('reports a simulator launch error without retrying or attempting to read the screen', () => {
  const result = fixture({ launch: ['error'] })
  expect(result.status, result.stderr).toBe(3)
  expect(result.calls).toEqual(['launch:error'])
  expect(result.screenshot).toBeNull()
}, 30_000)
