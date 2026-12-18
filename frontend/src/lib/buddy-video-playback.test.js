import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { playSegments } from './buddy-video-playback.js'

const reps = [{ start: 1, peak: 1.4, end: 2 }, { start: 6, peak: 7.5, end: 9 }]

class Player extends EventTarget {
  constructor(opts = {}) {
    super()
    Object.assign(this, {
      src: 'blob:clip', readyState: 4, duration: 10, loop: true, playbackRate: 1,
      time: 0, paused: false, seeking: false, seeks: [],
    }, opts)
    this.pause = vi.fn(() => { this.paused = true })
    this.play = vi.fn(() => { this.paused = false; return Promise.resolve() })
    vi.spyOn(this, 'addEventListener')
    vi.spyOn(this, 'removeEventListener')
  }
  get currentTime() { return this.time }
  set currentTime(time) {
    if (this.readyState < 1 || this.badSeek) throw new Error('Cannot seek')
    this.seeks.push(time)
    this.time = time
    this.seeking = !!this.slowSeek
  }
  emit(event, state = {}) {
    Object.assign(this, state)
    this.dispatchEvent(new Event(event))
  }
}

let done, a, b
const start = () => playSegments([a, b], reps, done)
const expectReleased = () => {
  expect(a.loop).toBe(true)
  expect(b.loop).toBe(false)
  expect(vi.getTimerCount()).toBe(0)
  for (const v of [a, b]) {
    for (const [event, fn] of v.addEventListener.mock.calls) expect(v.removeEventListener).toHaveBeenCalledWith(event, fn)
  }
}

beforeEach(() => {
  vi.useFakeTimers()
  a = new Player()
  b = new Player({ loop: false })
  done = vi.fn()
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('comparing two Buddy repetitions', () => {
  it('waits for both seeks and decoded frames before playing together, without waiting on play promises', () => {
    a.slowSeek = b.slowSeek = true
    a.readyState = 0
    a.play.mockReturnValue(new Promise(() => {}))
    b.play.mockReturnValue(undefined) // older Safari
    const cancel = start()
    expect([a.paused, b.paused, a.loop, b.loop]).toEqual([true, true, false, false])
    expect(a.seeks).toEqual([])
    expect(b.seeks).toEqual([6])
    a.emit('loadedmetadata', { readyState: 1 })
    expect(a.seeks).toEqual([1])
    b.emit('seeked', { seeking: false })
    a.emit('timeupdate')
    expect(b.play).not.toHaveBeenCalled()
    a.emit('seeked', { seeking: false })
    expect(a.play).not.toHaveBeenCalled()
    a.emit('loadeddata', { readyState: 2 })
    expect(b.play).not.toHaveBeenCalled()
    a.emit('canplay', { readyState: 3 })
    a.emit('canplay')
    for (const v of [a, b]) expect(v.play).toHaveBeenCalledTimes(1)
    cancel()
    expect(done).not.toHaveBeenCalled()
    expectReleased()
  })

  it('handles a no-op seek and stops each rep independently, clamping a late timeupdate', () => {
    a.time = 1
    const cancel = start()
    expect(a.seeks).toEqual([])
    expect(b.seeks).toEqual([6])
    a.emit('timeupdate', { time: 2.2 })
    expect(a.time).toBe(2)
    expect(a.paused).toBe(true)
    expect(b.paused).toBe(false)
    expect(done).not.toHaveBeenCalled()
    b.emit('ended', { time: 9, ended: true })
    b.emit('timeupdate')
    cancel()
    expect(b.paused).toBe(true)
    expect(done).toHaveBeenCalledExactlyOnceWith('ended')
    expectReleased()
  })

  it('uses the media clock even with sparse timeupdates, buffering and a speed change', () => {
    a.playbackRate = b.playbackRate = 0.5
    start()
    vi.advanceTimersByTime(2000) // buffering, neither media clock has advanced
    expect([a.paused, b.paused]).toEqual([false, false])
    a.emit('timeupdate', { time: 1.9 })
    vi.advanceTimersByTime(100)
    expect(a.paused).toBe(false)
    a.time = 2
    vi.advanceTimersByTime(101)
    expect(a.paused).toBe(true)
    expect(a.playbackRate).toBe(0.5)
    b.emit('ratechange', { time: 8.75, playbackRate: 1 })
    b.time = 9
    vi.advanceTimersByTime(250)
    expect(b.playbackRate).toBe(1)
    expect(done).toHaveBeenCalledExactlyOnceWith('ended')
    expectReleased()
  })

  it('stops at the last presented frame and ignores stale frame callbacks after cancellation', () => {
    const frames = []
    for (const v of [a, b]) {
      v.requestVideoFrameCallback = vi.fn(fn => frames.push(fn))
      v.cancelVideoFrameCallback = vi.fn()
    }
    const cancel = start()
    frames[0](0, { mediaTime: 1.2 })
    frames[2](0, { mediaTime: 2 })
    expect(a.paused).toBe(true)
    expect(b.paused).toBe(false)
    cancel()
    expect(b.cancelVideoFrameCallback).toHaveBeenCalledWith(2)
    b.time = 9.5
    b.paused = false
    frames[1](0, { mediaTime: 9 })
    expect(b.time).toBe(9.5)
    expect(b.paused).toBe(false)
    expect(done).not.toHaveBeenCalled()
    expectReleased()
  })

  it('disposes a pending seek without starting the players or reporting a result', () => {
    b.slowSeek = true
    const cancel = start()
    cancel()
    cancel()
    b.emit('seeked', { seeking: false })
    a.emit('error')
    vi.advanceTimersByTime(12000)
    for (const v of [a, b]) expect(v.play).not.toHaveBeenCalled()
    expect(done).not.toHaveBeenCalled()
    expectReleased()
  })

  it('never starts or repositions a replacement source while waiting for the other seek', () => {
    b.slowSeek = true
    start()
    Object.assign(a, { src: 'blob:new-clip', time: 4, paused: false })
    b.emit('seeked', { seeking: false })
    expect([a.time, a.paused]).toEqual([4, false])
    for (const v of [a, b]) expect(v.play).not.toHaveBeenCalled()
    expect(done).toHaveBeenCalledExactlyOnceWith('error')
    expectReleased()
  })

  it('does not rewind or pause a replacement source on a delayed timeupdate', () => {
    start()
    a.emit('timeupdate', { src: 'blob:replacement', time: 7 })
    expect([a.time, a.paused, b.paused]).toEqual([7, false, true])
    expect(done).toHaveBeenCalledExactlyOnceWith('error')
    expectReleased()
  })

  it('does not let an old promise or cancel affect a newer comparison on the same players', async () => {
    let reject, resolve
    a.play.mockReturnValueOnce(new Promise((_, fail) => { reject = fail }))
    b.play.mockReturnValueOnce(new Promise(ok => { resolve = ok }))
    const old = start()
    const next = vi.fn()
    const cancel = playSegments([a, b], [reps[1], reps[0]], next)
    reject(new Error('Previous play aborted'))
    resolve()
    await Promise.resolve()
    old()
    expect([a.time, b.time, a.paused, b.paused, a.loop, b.loop]).toEqual([6, 1, false, false, false, false])
    cancel()
    expect(done).not.toHaveBeenCalled()
    expect(next).not.toHaveBeenCalled()
    expectReleased()
  })

  it('ignores an AbortError from pausing a finished side while its partner continues', async () => {
    let reject
    a.play.mockReturnValueOnce(new Promise((_, fail) => { reject = fail }))
    start()
    a.emit('timeupdate', { time: 2 })
    reject(new Error('AbortError'))
    await Promise.resolve()
    expect(b.paused).toBe(false)
    b.emit('timeupdate', { time: 9 })
    expect(done).toHaveBeenCalledExactlyOnceWith('ended')
    expectReleased()
  })

  it.each(['error', 'emptied', 'abort'])('stops the pair after %s and removes listeners', event => {
    start()
    b.emit(event)
    a.emit('ended', { time: 2 })
    expect([a.paused, b.paused]).toEqual([true, true])
    expect(done).toHaveBeenCalledExactlyOnceWith('error')
    expectReleased()
  })

  it.each(['metadata', 'seek', 'play'])('times out a stalled %s step, including a never-settled play()', stage => {
    if (stage === 'metadata') b.readyState = 0
    if (stage === 'seek') b.slowSeek = true
    if (stage === 'play') b.play.mockReturnValueOnce(new Promise(() => {}))
    start()
    if (stage === 'play') a.emit('timeupdate', { time: 2 })
    vi.advanceTimersByTime(12000)
    b.emit('canplay', { readyState: 4 })
    expect([a.paused, b.paused]).toEqual([true, true])
    expect(done).toHaveBeenCalledExactlyOnceWith('error')
    expectReleased()
  })

  it.each(['seek', 'throw', 'reject', 'tooShort'])('handles a %s failure on one side only once', async kind => {
    if (kind === 'seek') b.badSeek = true
    if (kind === 'throw') b.play.mockImplementation(() => { throw new Error('Blocked') })
    if (kind === 'reject') b.play.mockRejectedValue(new Error('Not allowed'))
    if (kind === 'tooShort') b.duration = 7
    start()
    await Promise.resolve()
    expect([a.paused, b.paused]).toEqual([true, true])
    expect(done).toHaveBeenCalledExactlyOnceWith('error')
    expectReleased()
  })

  it('rejects invalid input without moving the videos', () => {
    playSegments([a, b], [reps[0], { start: 1, peak: NaN, end: 2 }], done)()
    expect(done).toHaveBeenCalledExactlyOnceWith('error')
    expect([a.seeks, b.seeks]).toEqual([[], []])
    expectReleased()
  })
})
