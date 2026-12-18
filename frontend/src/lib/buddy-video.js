import { appBase } from './app-base.js'
import { reviewPressFrames } from './buddy-video-reps.js'
import { PHONE_VIDEO_SEC } from './set-videos.js'

export function canReviewSet(user, exId) {
  return import.meta.env.VITE_BUDBOOST_VIDEO_PILOT === '1' &&
    user?.buddyVideoPilot === true && !!user.id && exId === '0405'
}

// Every seek and inference is cancellable, including a stalled model download.
function waitFor(target, event, signal, timeout = 10000) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason)
    const cleanup = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', fail)
      target.removeEventListener('error', fail)
      target.removeEventListener(event, done)
    }
    const fail = () => {
      cleanup()
      reject(signal.reason ?? new Error('Video review unavailable'))
    }
    const done = e => {
      cleanup()
      resolve(e.data)
    }
    const timer = setTimeout(fail, timeout)
    signal.addEventListener('abort', fail)
    target.addEventListener('error', fail)
    target.addEventListener(event, done)
  })
}

// Decode a separate copy so seeking to a sample never changes playback in the visible player.
export async function reviewPress(url, signal, onProgress, onMetadata) {
  const clip = document.createElement('video')
  clip.muted = true
  clip.playsInline = true
  clip.preload = 'auto'
  let worker
  try {
    clip.src = url
    await waitFor(clip, 'loadeddata', signal)
    const duration = clip.duration
    if (!Number.isFinite(duration) || duration <= 0 || !clip.videoWidth || !clip.videoHeight) {
      return { status: 'inconclusive', reason: 'duration' }
    }
    // The local QA tool can reject a mismatched reference before downloading the model.
    onMetadata?.(duration)
    if (duration > PHONE_VIDEO_SEC + 0.1) return { status: 'inconclusive', reason: 'duration' }

    const scale = 256 / Math.max(clip.videoWidth, clip.videoHeight)
    const width = Math.round(clip.videoWidth * scale)
    const height = Math.round(clip.videoHeight * scale)
    const canvas = document.createElement('canvas')
    canvas.width = Math.ceil(width / 32) * 32
    canvas.height = Math.ceil(height / 32) * 32
    const context = canvas.getContext('2d', { willReadFrequently: true })
    worker = new Worker(appBase() + 'buddy-video/worker.js')
    if (await waitFor(worker, 'message', signal, 60000) !== 'ready') throw new Error('Model unavailable')

    const frames = []
    const samples = Math.ceil(duration * 10)
    for (let sample = 0; sample < samples; sample++) {
      if (sample > 0) {
        clip.currentTime = sample / 10
        await waitFor(clip, 'seeked', signal)
      }
      context.drawImage(clip, 0, 0, width, height)
      const pixels = context.getImageData(0, 0, canvas.width, canvas.height)
      worker.postMessage({ pixels, width, height, reportMultiple: true }, [pixels.data.buffer])
      const detection = await waitFor(worker, 'message', signal)
      frames.push(detection === 'multiple'
        ? { seconds: clip.currentTime, multiple: true }
        : { seconds: clip.currentTime, landmarks: detection })
      onProgress((sample + 1) / samples)
    }
    const review = reviewPressFrames(frames)
    if (review.status !== 'ok') return review
    // The face is only used to reject oblique angles. Keep just the body for
    // the optional replay overlay, in the player and never in the workout.
    for (const { landmarks } of frames) {
      if (landmarks) delete landmarks[0]
    }
    return { ...review, frames }
  } finally {
    worker?.terminate()
    clip.removeAttribute('src')
    clip.load()
  }
}
