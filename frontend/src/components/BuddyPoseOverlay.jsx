import { useLayoutEffect, useState } from 'react'

// MoveNet shoulders, elbows, wrists and hips only.
const joints = [5, 6, 7, 8, 9, 10, 11, 12]
const links = [[5, 6], [5, 7], [7, 9], [6, 8], [8, 10], [5, 11], [6, 12], [11, 12]]

function visible(point) {
  return point && Number.isFinite(point.score) && point.score >= 0.4 && point.score <= 1 &&
    Number.isFinite(point.x) && point.x > 0 && point.x < 1 &&
    Number.isFinite(point.y) && point.y > 0 && point.y < 1
}

export default function BuddyPoseOverlay({ player, frames }) {
  const [[width, height], setSize] = useState([0, 0])
  const [points, setPoints] = useState(null)

  useLayoutEffect(() => {
    const video = player.current
    if (!video || !frames?.length) {
      setPoints(null)
      return
    }
    const videoClock = typeof video.requestVideoFrameCallback === 'function' &&
      typeof video.cancelVideoFrameCallback === 'function'
    let pending = null

    function show(seconds) {
      // Use half the 100 ms sample interval, tolerating rounding at exact midpoints.
      const sample = frames.find(frame => Number.isFinite(frame?.seconds) && Math.abs(frame.seconds - seconds) <= 0.050001)
      setPoints(sample?.landmarks ?? null)
    }
    function schedule() {
      if (pending !== null || video.paused || video.ended || video.seeking) return
      const present = (_, metadata) => {
        if (pending !== handle) return
        pending = null
        show(metadata?.mediaTime ?? video.currentTime)
        schedule()
      }
      const handle = videoClock ? video.requestVideoFrameCallback(present) : requestAnimationFrame(present)
      pending = handle
    }
    function cancel() {
      if (pending === null) return
      if (videoClock) video.cancelVideoFrameCallback(pending)
      else cancelAnimationFrame(pending)
      pending = null
    }
    function hide() {
      cancel()
      setPoints(null)
    }
    function sync() {
      if (video.seeking) return hide()
      show(video.currentTime)
      if (video.paused || video.ended) cancel()
      else schedule()
    }
    function resize() {
      setSize([video.videoWidth, video.videoHeight])
      sync()
    }
    const events = {
      loadedmetadata: resize, resize, play: sync, pause: sync, ended: sync,
      seeking: hide, seeked: sync, emptied: hide, error: hide,
    }
    for (const [type, handler] of Object.entries(events)) video.addEventListener(type, handler)
    resize()
    return () => {
      cancel()
      for (const [type, handler] of Object.entries(events)) video.removeEventListener(type, handler)
    }
  }, [player, frames])

  if (!width || !height || !points) return null
  const shown = joints.filter(index => visible(points[index]))
  if (!shown.length) return null
  const path = links.filter(([a, b]) => shown.includes(a) && shown.includes(b))
    .map(([a, b]) => `M${points[a].x * width} ${points[a].y * height}L${points[b].x * width} ${points[b].y * height}`)
    .join(' ')

  // The SVG viewport fills .fv-stage. "meet" matches the video's centered object-fit: contain,
  // including letterboxing, even when the stage's aspect ratio is clamped or the device rotates.
  return <svg aria-hidden="true" focusable="false" width="100%" height="100%"
    style={{ position: 'absolute', inset: 0, pointerEvents: 'none' }}
    viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="xMidYMid meet"
    fill="none" stroke="#101826" strokeLinecap="round">
    <path d={path} strokeWidth="4" vectorEffect="non-scaling-stroke" />
    <path d={path} stroke="#FF6B35" strokeWidth="2.5" vectorEffect="non-scaling-stroke" />
    {shown.map(index => <circle key={index} cx={points[index].x * width} cy={points[index].y * height}
      r={Math.max(width, height) * 0.009} fill="#F5F7FA" strokeWidth="1.5" vectorEffect="non-scaling-stroke" />)}
  </svg>
}
