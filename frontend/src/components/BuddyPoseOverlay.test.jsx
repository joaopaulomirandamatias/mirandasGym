// @vitest-environment happy-dom
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import BuddyPoseOverlay from './BuddyPoseOverlay.jsx'

function pose(x = 0.25) {
  const landmarks = Array(17)
  landmarks[0] = { x: 0.5, y: 0.1, score: 1 }
  for (const index of [5, 6, 7, 8, 9, 10, 11, 12]) {
    landmarks[index] = { x: index % 2 ? x : 0.75, y: 0.5, score: 0.7 }
  }
  return landmarks
}

let root, host, video, player
const mount = frames => act(() => root.render(<BuddyPoseOverlay player={player} frames={frames} />))
const event = type => act(() => { video.dispatchEvent(new Event(type)) })

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  host = document.createElement('div')
  root = createRoot(host)
  video = document.createElement('video')
  player = { current: video }
  const playback = { videoWidth: 720, videoHeight: 1280, currentTime: 0, paused: true, seeking: false, ended: false }
  for (const [name, value] of Object.entries(playback)) Object.defineProperty(video, name, { value, writable: true })
})

afterEach(() => {
  if (root) act(() => root.unmount())
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('Buddy pose overlay', () => {
  it('matches a centered, contained video in portrait and landscape with no layout or input changes', () => {
    video.videoWidth = video.videoHeight = 0
    mount([{ seconds: 0, landmarks: pose() }])
    expect(host.querySelector('svg')).toBeNull()
    video.videoWidth = 720
    video.videoHeight = 1280
    event('loadedmetadata')
    const svg = host.querySelector('svg')
    expect(svg.style.position).toBe('absolute')
    expect(svg.style.pointerEvents).toBe('none')
    expect(svg.getAttribute('width')).toBe('100%')
    expect(svg.getAttribute('height')).toBe('100%')
    expect(svg.getAttribute('preserveAspectRatio')).toBe('xMidYMid meet')
    expect(svg.getAttribute('viewBox')).toBe('0 0 720 1280')
    expect(svg.querySelector('circle').getAttribute('cx')).toBe('180')
    expect(svg.querySelector('circle').getAttribute('cy')).toBe('640')
    video.videoWidth = 1920
    video.videoHeight = 800
    event('resize')
    expect(svg.getAttribute('viewBox')).toBe('0 0 1920 800')
    expect(svg.querySelector('circle').getAttribute('cx')).toBe('480')
    expect(svg.querySelector('circle').getAttribute('cy')).toBe('400')
  })

  it('only draws confident body joints and omits every link to a hidden joint', () => {
    const points = pose()
    points[7] = { x: 0.2, y: 0.2, score: 0.3 }
    points[8].x = 1.1
    points[9].score = NaN
    mount([{ seconds: 0, landmarks: points }])
    expect(host.querySelectorAll('circle')).toHaveLength(5)
    expect(host.querySelector('path').getAttribute('d').match(/M/g)).toHaveLength(4)
    expect(host.querySelector('circle[cy="128"]')).toBeNull()
  })

  it('follows seeks while paused, clearing the old drawing during a seek and at recording gaps', () => {
    mount([{ seconds: 0, landmarks: pose() }, { seconds: 0.1, landmarks: null }, { seconds: 0.2, landmarks: pose(0.5) }])
    expect(host.querySelectorAll('circle')).toHaveLength(8)
    video.seeking = true
    event('seeking')
    expect(host.querySelector('svg')).toBeNull()
    video.seeking = false
    video.currentTime = 0.12
    event('seeked')
    expect(host.querySelector('svg')).toBeNull()
    video.currentTime = 0.22
    event('seeked')
    expect(host.querySelector('circle').getAttribute('cx')).toBe('360')
    video.currentTime = 1
    event('seeked')
    expect(host.querySelector('svg')).toBeNull()
  })

  it('keeps the drawing at a frame midpoint without stretching it across an actual gap', () => {
    video.currentTime = 1.25
    mount([{ seconds: 1.2, landmarks: pose() }, { seconds: 1.3, landmarks: pose(0.5) }])
    expect(host.querySelector('circle')).not.toBeNull()
    video.currentTime = 1.36
    event('seeked')
    expect(host.querySelector('svg')).toBeNull()
  })

  it('uses presented frame time and cancels callbacks and event listeners at pause or unmount', () => {
    const calls = []
    video.requestVideoFrameCallback = vi.fn(callback => calls.push(callback))
    video.cancelVideoFrameCallback = vi.fn()
    const add = vi.spyOn(video, 'addEventListener')
    const remove = vi.spyOn(video, 'removeEventListener')
    mount([{ seconds: 0, landmarks: pose() }, { seconds: 0.1, landmarks: pose(0.5) }])
    expect(calls).toHaveLength(0)
    video.paused = false
    event('play')
    act(() => calls[0](0, { mediaTime: 0.1 }))
    expect(host.querySelector('circle').getAttribute('cx')).toBe('360')
    expect(calls).toHaveLength(2)
    video.paused = true
    event('pause')
    expect(video.cancelVideoFrameCallback).toHaveBeenCalledWith(2)
    video.paused = false
    event('play')
    act(() => calls[1](0, { mediaTime: 0.1 }))
    expect(host.querySelector('circle').getAttribute('cx')).toBe('180')
    act(() => root.unmount())
    root = null
    expect(video.cancelVideoFrameCallback).toHaveBeenCalledWith(3)
    for (const [type, handler] of add.mock.calls) expect(remove).toHaveBeenCalledWith(type, handler)
    act(() => calls[2](0, { mediaTime: 0 }))
    expect(calls).toHaveLength(3)
  })

  it('uses the animation clock on older players and drops stale callbacks if the review changes', () => {
    video.requestVideoFrameCallback = undefined
    video.paused = false
    const calls = []
    vi.stubGlobal('requestAnimationFrame', callback => calls.push(callback))
    vi.stubGlobal('cancelAnimationFrame', vi.fn())
    mount([{ seconds: 0, landmarks: pose() }, { seconds: 0.1, landmarks: pose(0.5) }])
    video.currentTime = 0.1
    act(() => calls[0]())
    expect(host.querySelector('circle').getAttribute('cx')).toBe('360')
    mount([])
    expect(cancelAnimationFrame).toHaveBeenCalledWith(2)
    act(() => calls[1]())
    expect(calls).toHaveLength(2)
    expect(host.querySelector('svg')).toBeNull()
  })
})
