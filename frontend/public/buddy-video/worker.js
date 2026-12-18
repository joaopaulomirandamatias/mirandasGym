// Dedicated, short-lived worker. All model files are served from the app itself.
// Only the body points needed for this repetition counter go back to the player.
async function start() {
  // Include the downloads in the same failure path as model startup. Terminating
  // during a cold load may interrupt importScripts before the runtime exists.
  importScripts('v1/tf-core.min.js', 'v1/tf-converter.min.js', 'v1/tf-backend-wasm.min.js')
  const base = new URL('v1/', self.location.href)
  tf.wasm.setWasmPaths(base.href)
  await tf.setBackend('wasm')
  await tf.ready()
  const model = await tf.loadGraphModel(new URL('model.json', base).href)
  self.onmessage = ({ data }) => {
    const { pixels, width, height, reportMultiple } = data
    // MoveNet MultiPose returns six rows of 17 (y, x, confidence) triples and
    // five box values. The input is padded on the right or bottom to a multiple of 32.
    const rows = tf.tidy(() => {
      const input = tf.expandDims(tf.browser.fromPixels(pixels))
      return model.execute(input).dataSync()
    })
    const people = []
    for (let offset = 0; offset < rows.length; offset += 56) {
      if (rows[offset + 55] >= 0.25) people.push(offset)
    }
    if (people.length !== 1) {
      // Older tabs only understand a missing pose. No keypoints for bystanders.
      self.postMessage(reportMultiple && people.length > 1 ? 'multiple' : null)
      return
    }
    const landmarks = []
    for (const index of [0, 5, 6, 7, 8, 9, 10, 11, 12]) {
      const pos = people[0] + index * 3
      landmarks[index] = {
        x: rows[pos + 1] * pixels.width / width,
        y: rows[pos] * pixels.height / height,
        score: rows[pos + 2],
      }
    }
    self.postMessage(landmarks)
  }
  self.postMessage('ready')
}

start().catch(() => self.postMessage('unavailable'))
