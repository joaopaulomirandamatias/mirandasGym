// Pilot for a frontal seated dumbbell press. The thresholds identify visible movement
// phases only. They do not measure joint angles or grade a person's technique.
const LOW_ELBOW = 0.1
const HIGH_ELBOW = 0.7
const inFrame = coordinate => Number.isFinite(coordinate) && coordinate > 0 && coordinate < 1
const visible = point => point && inFrame(point.x) && inFrame(point.y) &&
  Number.isFinite(point.score) && point.score >= 0.4 && point.score <= 1

function pressPose(frame) {
  const { seconds, landmarks } = frame || {}
  if (!Number.isFinite(seconds) || seconds < 0 || !Array.isArray(landmarks)) return 'visibility'

  // MoveNet COCO keypoints: nose (0), shoulders, elbows, wrists and hips (5–12).
  const nose = landmarks[0]
  const [left, right, leftElbow, rightElbow, leftWrist, rightWrist, leftHip, rightHip] = landmarks.slice(5, 13)
  if (![nose, left, right, leftElbow, rightElbow, leftWrist, rightWrist, leftHip, rightHip].every(visible)) {
    return 'visibility'
  }

  const span = left.x - right.x
  const width = Math.abs(span)
  const leftForearm = leftElbow.y - leftWrist.y
  const rightForearm = rightElbow.y - rightWrist.y
  const forearm = Math.min(leftForearm, rightForearm)
  if (width < 0.06 || forearm < 0.025) return 'angle'
  // Reject obvious side views using the upper body centerline and arm separation.
  const center = (left.x + right.x) / 2
  const hips = (leftHip.x + rightHip.x) / 2
  if (Math.abs((nose.x + hips) / 2 - center) > 0.15 * width ||
    Math.abs(left.y - right.y) > 0.6 * forearm ||
    (leftWrist.x - rightWrist.x) / span < 0.25 || (leftElbow.x - rightElbow.x) / span < 0.5) {
    return 'angle'
  }

  // All height ratios use y alone. Pixel aspect ratio and portrait/landscape crops
  // otherwise change the apparent angle of a segment in normalized coordinates.
  const leftLift = (left.y - leftElbow.y) / leftForearm
  const rightLift = (right.y - rightElbow.y) / rightForearm
  const leftHeight = left.y - leftWrist.y
  const rightHeight = right.y - rightWrist.y
  return {
    seconds, span, forearm, x: center, y: (left.y + right.y) / 2,
    leftLift, rightLift, leftHeight, rightHeight,
    bottom: Math.max(leftLift, rightLift) <= LOW_ELBOW && Math.min(leftLift, rightLift) >= -0.9,
    top: Math.min(leftLift, rightLift) >= HIGH_ELBOW,
    height: Math.min(leftHeight, rightHeight),
  }
}

function discontinuous(previous, current) {
  const delta = current.seconds - previous.seconds
  const scale = current.span / previous.span
  // A cut between two poses must not substitute for the visible movement between them.
  const fullTransition = HIGH_ELBOW - LOW_ELBOW
  return delta <= 0 || delta > 0.35 || scale < 0.75 || scale > 1.33 ||
    Math.abs(current.x - previous.x) > 0.35 * Math.abs(previous.span) ||
    Math.abs(current.y - previous.y) > 0.5 * previous.forearm ||
    Math.abs(current.leftLift - previous.leftLift) >= fullTransition ||
    Math.abs(current.rightLift - previous.rightLift) >= fullTransition
}

// A change in the projected length of a forearm can mimic a high elbow even
// while the wrist stays still. Require actual travel on both sides of the peak.
function wristTravel(bottom, peak) {
  return Math.min(peak.leftHeight - bottom.leftHeight, peak.rightHeight - bottom.rightHeight) >= 0.5 * bottom.forearm
}

function backAtStart(start, pose) {
  return Math.max(pose.leftHeight - start.leftHeight, pose.rightHeight - start.rightHeight) <= 0.15 * start.forearm
}

/** Count visible cycles, independently of whether the full clip can be compared. */
export function analyzePress(frames, observe) {
  const reps = []
  let hidden = 0
  let oblique = 0
  let previous = null
  let start = null
  let peak = null

  for (const frame of Array.isArray(frames) ? frames : []) {
    const pose = frame?.multiple ? 'multiple' : pressPose(frame)
    const invalid = typeof pose === 'string'
    const problem = invalid ? pose : previous && discontinuous(previous, pose) ? 'cut' : null
    observe?.({
      seconds: frame?.seconds, reason: problem, top: !invalid && pose.top,
      interrupted: !!(problem && start && (peak || !previous?.bottom)),
    })
    if (problem) {
      if (pose === 'angle') oblique++
      else hidden++
      previous = start = peak = null
      if (invalid) continue
    }

    // Confirm each endpoint on consecutive samples. A low elbow alone may still
    // be part of the descent. Wait for both wrists to return near their baseline.
    if (pose.bottom && previous?.bottom) {
      if (peak && backAtStart(start, previous) && backAtStart(start, pose)) {
        if (peak.seconds - start.seconds >= 0.25 && previous.seconds - peak.seconds >= 0.25 &&
          wristTravel(start, peak) && wristTravel(previous, peak) && start.seconds >= (reps.at(-1)?.end ?? 0)) {
          reps.push({ start: start.seconds, peak: peak.seconds, end: previous.seconds })
        }
        start = peak = null
      }
      if (!peak) {
        const lowest = Math.min(start?.lowest ?? previous.height, pose.height)
        if (!start || pose.height <= lowest + 0.05 * pose.forearm) start = { ...pose, lowest }
      }
    } else if (peak && previous?.bottom) {
      // The next lift started before the preceding return could be confirmed.
      start = peak = null
    } else if (start && pose.top && previous?.top) {
      const highest = pose.height > previous.height ? pose : previous
      if (!peak || highest.height > peak.height) peak = highest
    }
    previous = pose
  }

  if (reps.length) return { status: 'ok', reps }
  const reason = oblique > hidden ? 'angle' : hidden ? 'visibility' : 'incomplete'
  return { status: 'inconclusive', reason, reps }
}

// The on-device detector samples at 10 Hz. A short loss while resting need
// not invalidate the set. Keep an interval for on-screen seeking, never poses.
const LOST_SAMPLES = 5
const LOST_FRACTION = 0.2

function inconclusive(reason, samples, first) {
  const result = { status: 'inconclusive', reason, reps: [] }
  let last = first
  while (samples[last + 1]?.reason === reason) last++
  const start = samples[first].seconds
  const end = samples[last].seconds
  if (Number.isFinite(start) && start >= 0 && Number.isFinite(end) && end >= start) {
    result.issue = { start, end }
  }
  return result
}

/** The player and the professional benchmark must refuse the same partial sets. */
export function reviewPressFrames(frames) {
  const samples = []
  const count = analyzePress(frames, sample => samples.push(sample))
  for (const reason of ['multiple', 'cut']) {
    const first = samples.findIndex(s => s.reason === reason)
    if (first >= 0) return inconclusive(reason, samples, first)
  }

  // One continuous gap may alternate between a missing point and a bad angle.
  // Also catch repeated short losses scattered throughout the clip.
  let lost = 0
  let streak = 0
  let longest = 0
  let first = -1
  for (const [i, sample] of samples.entries()) {
    if (!sample.reason) {
      streak = 0
      continue
    }
    lost++
    if (++streak > longest) {
      longest = streak
      first = i - streak + 1
    }
  }
  if (lost && (!count.reps.length || longest >= LOST_SAMPLES || lost / samples.length >= LOST_FRACTION)) {
    return inconclusive(samples[first].reason, samples, first)
  }
  const broken = samples.findIndex(sample => sample.interrupted)
  if (broken >= 0) return inconclusive(samples[broken].reason, samples, broken)

  // A confirmed peak outside any full cycle suggests an interrupted rep,
  // even if a later one was countable. Don't report a misleading median.
  let rep = 0
  for (const [i, sample] of samples.entries()) {
    if (!sample.top || !samples[i + 1]?.top) continue
    while (rep < count.reps.length && count.reps[rep].end < sample.seconds) rep++
    if (rep === count.reps.length || sample.seconds < count.reps[rep].start) {
      return { status: 'inconclusive', reason: 'incomplete', reps: [],
        issue: { start: sample.seconds, end: samples[i + 1].seconds } }
    }
  }
  return count
}
