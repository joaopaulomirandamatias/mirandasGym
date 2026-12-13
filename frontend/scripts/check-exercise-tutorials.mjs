import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { CATALOGUE, smOf } from '../src/lib/exercises.js'
import { muscleWeightsOf } from '../src/lib/muscles.js'
import ptBRNames from '../src/exercise-names/pt-BR.js'
import ptBRDescriptions from '../src/exercise-desc/pt-BR.js'
import ptBRInstructions from '../src/instr/pt-BR.js'
import { validTutorialEntry } from '../src/lib/exercise-tutorial-entry.js'
import publishedIndex from '../src/lib/budboost-exercise-tutorials.json' with { type: 'json' }
import reviewRecords from './exercise-tutorial-reviews.json' with { type: 'json' }

const defaultDirectory = fileURLToPath(new URL('../public/budboost-exercises/', import.meta.url))
const publicManifest = 'tutorials-v1.json'
const modes = ['source', 'web', 'mobile', 'disabled']
const hex = /^[0-9a-f]{64}$/
const object = value => value && typeof value === 'object' && !Array.isArray(value)
const hasText = value => typeof value === 'string' && value.trim().length > 0
const isSha256 = value => typeof value === 'string' && hex.test(value)

export const sha256 = data => createHash('sha256').update(data).digest('hex')

export function exerciseTutorialCard(exercise, {
  names = ptBRNames, instructions = ptBRInstructions, descriptions = ptBRDescriptions,
} = {}) {
  if (!exercise) return null
  const { id, n, bp, eq, tg, mg, sm } = exercise
  const name = names[id], description = descriptions[id], steps = instructions[id]
  if (![name, description, n, bp, eq, tg, mg].every(hasText) ||
      !Array.isArray(sm) || !sm.every(hasText) ||
      !Array.isArray(steps) || !steps.length || !steps.every(hasText)) return null
  // Fixed field order and raw Portuguese copy from the app define the contents of the review.
  const weights = Object.entries(muscleWeightsOf(exercise)).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
  return { id, name, description, catalogueName: n, bodyPart: bp, equipment: eq,
    target: tg, muscle: mg, secondary: sm,
    primaryTags: exercise.primaries?.length ? exercise.primaries : [tg],
    secondaryTags: exercise.secondaries?.length ? exercise.secondaries : smOf(exercise),
    muscleWeights: Object.fromEntries(weights), steps }
}

function sourceIsVersioned(source) {
  if (!object(source) || typeof source.fileId !== 'string' || !/^[A-Za-z0-9_-]{10,128}$/.test(source.fileId) ||
      typeof source.modifiedAt !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(source.modifiedAt)) return false
  const time = Date.parse(source.modifiedAt)
  if (!Number.isFinite(time) || new Date(time).toISOString() !== source.modifiedAt.replace(/:(\d{2})Z$/, ':$1.000Z')) return false
  return isSha256(source.sha256)
}

function regularFile(path) {
  if (!lstatSync(path).isFile()) throw new Error(`${path}: expected a regular file`)
  return readFileSync(path)
}

function mediaHash(path, extension) {
  const bytes = regularFile(path)
  const four = offset => bytes.toString('ascii', offset, offset + 4)
  const expectedFormat = extension === 'mp4' ? four(4) === 'ftyp' : four(0) === 'RIFF' && four(8) === 'WEBP'
  if (!expectedFormat) throw new Error(`${path}: invalid ${extension.toUpperCase()} header`)
  return sha256(bytes)
}

function directoryEntries(directory) {
  try {
    if (!lstatSync(directory).isDirectory()) throw new Error(`${directory}: expected a real directory`)
    return readdirSync(directory)
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
}

function checkFiles(directory, expected, mode, index) {
  let entries
  try { entries = directoryEntries(directory) }
  catch (error) { return [error.message] }
  if (!entries && !expected.size) return []
  if (!entries) return [`${directory}: tutorial directory missing`]
  const problems = entries.filter(name => !expected.has(name)).map(name => `${directory}/${name}: unexpected file`)
  for (const [name, details] of expected) {
    if (!entries.includes(name)) {
      problems.push(`${directory}/${name}: missing`)
      continue
    }
    const path = join(directory, name)
    try {
      if (name === publicManifest && mode === 'web') {
        const actual = JSON.parse(regularFile(path).toString('utf8'))
        if (!object(actual) || Object.keys(actual).length !== Object.keys(index).length ||
            Object.entries(index).some(([id, stem]) => actual[id] !== stem)) {
          problems.push(`${path}: public index differs from the reviewed catalogue`)
        }
      } else if (details && mediaHash(path, details.extension) !== details.digest) {
        problems.push(`${path}: SHA-256 differs from the reviewed file`)
      }
    } catch (error) {
      problems.push(error instanceof SyntaxError ? `${path}: invalid JSON in the public index` : error.message)
    }
  }
  return problems
}

export function checkExerciseTutorials(directory = defaultDirectory, {
  mode = 'source', index = publishedIndex, reviews = reviewRecords, catalogue = CATALOGUE,
  names = ptBRNames, instructions = ptBRInstructions, descriptions = ptBRDescriptions,
} = {}) {
  if (!modes.includes(mode)) return [`Unknown tutorial validation mode: ${mode}`]
  const expected = new Map()
  if (mode === 'disabled') return checkFiles(directory, expected, mode, index)
  if (!object(index) || !object(reviews)) return ['Invalid tutorial index or review ledger']
  const problems = []
  const videoDigests = new Set()

  // Keep old receipts in the ledger, but only active versions occupy the public directory.
  for (const [stem, review] of Object.entries(reviews)) {
    if (!object(review) || typeof review.exerciseId !== 'string' || !validTutorialEntry(review.exerciseId, stem) ||
        !sourceIsVersioned(review.source) ||
        ![review.videoSha256, review.posterSha256, review.cardSha256].every(isSha256)) {
      problems.push(`Invalid tutorial review: ${stem}`)
    }
  }

  for (const [id, stem] of Object.entries(index)) {
    if (!validTutorialEntry(id, stem)) {
      problems.push(`Exercise ${id}: invalid tutorial stem`)
      continue
    }
    const review = Object.hasOwn(reviews, stem) ? reviews[stem] : null
    if (review?.exerciseId !== id) problems.push(`Exercise ${id}: missing review for ${stem}`)
    const exercise = catalogue.find(entry => entry.id === id)
    if (!exercise) problems.push(`Unknown tutorial exercise: ${id}`)
    const card = exerciseTutorialCard(exercise, { names, instructions, descriptions })
    if (exercise && !card) problems.push(`Exercise ${id}: incomplete Portuguese catalogue card`)
    if (card && review?.exerciseId === id && sha256(JSON.stringify(card)) !== review.cardSha256) {
      problems.push(`Exercise ${id}: catalogue card differs from the reviewed card`)
    }
    if (isSha256(review?.videoSha256)) {
      if (videoDigests.has(review.videoSha256)) problems.push(`Exercise ${id}: video already assigned to another exercise`)
      videoDigests.add(review.videoSha256)
    }
    expected.set(`${stem}.mp4`, isSha256(review?.videoSha256) ? { extension: 'mp4', digest: review.videoSha256 } : null)
    expected.set(`${stem}.webp`, isSha256(review?.posterSha256) ? { extension: 'webp', digest: review.posterSha256 } : null)
  }
  if (mode === 'web') expected.set(publicManifest, null)
  return [...problems, ...checkFiles(directory, expected, mode, index)]
}

function describeCandidate(id, stem, directory) {
  if (!validTutorialEntry(id, stem)) throw new Error('An exercise ID and its matching tutorial stem are required')
  const card = exerciseTutorialCard(CATALOGUE.find(entry => entry.id === id))
  if (!card) throw new Error(`Exercise ${id}: missing exercise or incomplete Portuguese catalogue card`)
  if (!directoryEntries(directory)) throw new Error(`${directory}: tutorial directory missing`)
  return {
    exerciseId: id, stem, card, cardSha256: sha256(JSON.stringify(card)),
    videoSha256: mediaHash(join(directory, `${stem}.mp4`), 'mp4'),
    posterSha256: mediaHash(join(directory, `${stem}.webp`), 'webp'),
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [mode = 'source', arg, stem, staging] = process.argv.slice(2)
  try {
    if (mode === '--describe') {
      console.log(JSON.stringify(describeCandidate(arg, stem, staging || defaultDirectory), null, 2))
    } else {
      const problems = checkExerciseTutorials(arg || defaultDirectory, { mode })
      if (problems.length) throw new Error(problems.join('\n'))
      console.log(`Exercise tutorials OK (${mode})`)
    }
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
