// A second comparison can reuse either player before the previous play() settles.
const sessions = new WeakMap()
const TIMEOUT = 10_000
const SEEK_TOLERANCE = 0.01

const validRep = rep => rep && [rep.start, rep.peak, rep.end].every(Number.isFinite) &&
  rep.start >= 0 && rep.start < rep.peak && rep.peak < rep.end

/** Start both reps together at their own offsets. Return a synchronous, silent cancel. */
export function playSegments(videos, reps, onDone) {
  if (videos?.length !== 2 || !videos[0] || !videos[1] || videos[0] === videos[1] ||
      reps?.length !== 2 || !validRep(reps[0]) || !validRep(reps[1])) {
    onDone('error')
    return () => {}
  }
  for (const video of videos) sessions.get(video)?.()
  const tracks = videos.map((video, i) => ({
    video, src: video.src, loop: video.loop, start: reps[i].start, end: reps[i].end,
    last: reps[i].start, positioned: false, done: false, frame: null,
  }))
  let playing = false
  let closed = false
  const cancel = () => finish()
  const fail = () => finish('error')

  function clear(track) {
    clearTimeout(track.deadline)
    clearTimeout(track.watchdog)
    if (track.frame !== null) track.video.cancelVideoFrameCallback(track.frame)
    track.frame = null
  }

  function finish(status) {
    if (closed) return
    closed = true
    for (const track of tracks) {
      const { video } = track
      clear(track)
      for (const [event, listener] of Object.entries(track.listeners)) video.removeEventListener(event, listener)
      sessions.delete(video)
      if (!track.done && video.src === track.src) video.pause()
      video.loop = track.loop
    }
    if (status) onDone(status)
  }

  function resetWatchdog(track) {
    clearTimeout(track.watchdog)
    track.watchdog = setTimeout(fail, TIMEOUT)
  }

  // timeupdate can be hundreds of milliseconds apart. Also check the media clock at
  // the expected end, recalculating when speed changes or the decoder has stalled.
  function check(track, frameTime) {
    if (closed || track.done) return
    const { video, start, end } = track
    if (video.src !== track.src || video.error) return fail()
    const now = video.currentTime
    if (now < start - SEEK_TOLERANCE || (video.ended && now < end - SEEK_TOLERANCE)) return fail()
    if (now >= end || frameTime >= end || video.ended) {
      track.done = true
      clear(track)
      video.pause()
      // A delayed callback must not leave the next rep on screen.
      if (now > end) {
        try { video.currentTime = end } catch { return fail() }
      }
      if (tracks.every(t => t.done)) finish('ended')
      return
    }
    if (now > track.last) {
      track.last = now
      resetWatchdog(track)
    }
    clearTimeout(track.deadline)
    const remaining = (end - now) * 1000 / video.playbackRate
    track.deadline = setTimeout(() => check(track), Math.max(4, Math.min(500, remaining)))
    if (track.frame === null && typeof video.requestVideoFrameCallback === 'function' &&
        typeof video.cancelVideoFrameCallback === 'function') {
      track.frame = video.requestVideoFrameCallback((_, meta) => {
        track.frame = null
        check(track, meta?.mediaTime)
      })
    }
  }

  function sync(track) {
    if (closed || track.done) return
    if (playing) return check(track)
    const { video, start, end } = track
    if (tracks.some(t => t.video.src !== t.src || t.video.error)) return fail()
    if (video.readyState < 1) return // HAVE_NOTHING: assigning currentTime can fail.
    if (end > video.duration + SEEK_TOLERANCE) return fail()
    if (!track.positioned) {
      track.positioned = true
      // Seeking to the current time need not produce a seeked event.
      if (video.currentTime !== start) {
        try { video.currentTime = start } catch { return fail() }
      }
    }
    // A decoded still (HAVE_CURRENT_DATA) is not yet enough to advance both videos.
    if (playing || closed || !tracks.every(t => t.positioned && !t.video.seeking &&
        t.video.readyState >= 3 && Math.abs(t.video.currentTime - t.start) <= SEEK_TOLERANCE)) return

    // Neither play() waits on the other player's promise. An old rejection (including
    // AbortError from our own pause) cannot stop a later comparison.
    playing = true
    for (const t of tracks) {
      if (closed) return
      if (t.video.src !== t.src) return fail()
      resetWatchdog(t)
      try {
        t.video.play()?.catch(() => { if (!t.done) fail() })
      } catch { return fail() }
      check(t)
    }
  }

  for (const track of tracks) {
    const { video } = track
    sessions.set(video, cancel)
    video.pause()
    video.loop = false
    const update = () => sync(track)
    track.listeners = {
      error: fail, emptied: fail, abort: fail, loadedmetadata: update, loadeddata: update,
      canplay: update, seeked: update, playing: update, ratechange: update, timeupdate: update, ended: update,
    }
    for (const [event, listener] of Object.entries(track.listeners)) video.addEventListener(event, listener)
    resetWatchdog(track)
  }
  for (const track of tracks) sync(track)
  return cancel
}
