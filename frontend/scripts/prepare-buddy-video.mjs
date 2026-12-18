// Run only for builds with the on-device Buddy video pilot. Nothing is fetched by the app
// from a third-party origin. The model and the TF.js runtime live alongside the worker.
import { createHash } from 'node:crypto'
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'

const root = fileURLToPath(new URL('../', import.meta.url))
const output = join(root, 'public/buddy-video/v1')
const source = 'https://tfhub.dev/google/tfjs-model/movenet/multipose/lightning/1'
const modelFiles = {
  'group1-shard1of3.bin': '67b47c89fdec3307e0523e7e9854ea762e7e8f332c71e7a255d94eff96b37f7c',
  'group1-shard2of3.bin': '44e8bcd60443be39f69c53242324bdf1ef7e19a934816097e00f05792c71baa5',
  'group1-shard3of3.bin': 'bebbeadc125f787f07948865c88d1a998d9f3fc1f67e1ecaa7e76f8e5fdf8bf0',
  'model.json': '7d1875fc5508a0e094de7f4c6a9ab8037680fde8f1c8780da9b09d966983ae7a',
}
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
const fromPackage = path => readFileSync(join(root, 'node_modules', path))

function cached(name) {
  const path = join(output, name)
  if (lstatSync(path, { throwIfNoEntry: false })?.isFile()) return readFileSync(path)
}

async function modelFile([name, digest]) {
  const local = cached(name)
  if (local && sha256(local) === digest) return [name, local]
  const response = await fetch(`${source}/${name}?tfjs-format=file`, { signal: AbortSignal.timeout(60000) })
  if (!response.ok) throw new Error(`${name}: HTTP ${response.status}`)
  const bytes = Buffer.from(await response.arrayBuffer())
  if (sha256(bytes) !== digest) throw new Error(`${name}: SHA-256 mismatch`)
  return [name, bytes]
}

const runtime = [
  ['tfjs-core', 'tf-core.min.js'],
  ['tfjs-converter', 'tf-converter.min.js'],
  ['tfjs-backend-wasm', 'tf-backend-wasm.min.js'],
  ['tfjs-backend-wasm', 'tfjs-backend-wasm.wasm'],
  ['tfjs-backend-wasm', 'tfjs-backend-wasm-simd.wasm'],
  ['tfjs-backend-wasm', 'tfjs-backend-wasm-threaded-simd.wasm'],
]
const files = runtime.map(([pkg, name]) => [name, fromPackage(`@tensorflow/${pkg}/dist/${name}`)])
// The TF.js packages include the copyright notice in each JS file. jsQR ships the full
// unmodified Apache 2.0 text, which is also used by TensorFlow.js.
files.push(['LICENSE.txt', Buffer.from(
  `MoveNet MultiPose Lightning v1 · Google · ${source}\n` +
  'TensorFlow.js 4.22.0 · Copyright 2024 Google LLC · https://github.com/tensorflow/tfjs\n\n' +
  fromPackage('jsqr/LICENSE').toString('utf8')
)])
files.push(...await Promise.all(Object.entries(modelFiles).map(modelFile)))

// Verify everything before writing. Publish a new bundle in one rename. For repairs,
// replace only damaged files, each atomically, with the manifest last.
const changed = files.filter(([name, bytes]) => !cached(name)?.equals(bytes))
if (changed.length) {
  const staged = mkdtempSync(join(root, '.buddy-video-'))
  try {
    for (const [name, bytes] of files) writeFileSync(join(staged, name), bytes)
    mkdirSync(join(root, 'public/buddy-video'), { recursive: true })
    try {
      renameSync(staged, output)
    } catch (error) {
      if (!['EEXIST', 'ENOTEMPTY'].includes(error.code) || !lstatSync(output).isDirectory()) throw error
      for (const [name] of changed) renameSync(join(staged, name), join(output, name))
    }
  } finally {
    rmSync(staged, { recursive: true, force: true })
  }
}
console.log(`Buddy video ready: ${files.length} files in ${output}`)
