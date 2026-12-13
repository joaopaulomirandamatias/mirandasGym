import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { CATALOGUE } from '../src/lib/exercises.js'
import { checkExerciseTutorials, exerciseTutorialCard, sha256 } from './check-exercise-tutorials.mjs'

const publishedDirectory = fileURLToPath(new URL('../public/budboost-exercises', import.meta.url))
const exerciseId = '0025'
const stem = '0025-bench-press-v2'
const videoName = `${stem}.mp4`
const posterName = `${stem}.webp`
const manifest = 'tutorials-v1.json'
const video = Buffer.concat([
  Buffer.from([0, 0, 0, 20]), Buffer.from('ftypisom'), Buffer.from([0, 0, 0, 0]), Buffer.from('isom'),
])
const poster = Buffer.concat([Buffer.from('RIFF'), Buffer.from([4, 0, 0, 0]), Buffer.from('WEBP')])
let tempRoot
let mediaDirectory

function writeFile(name, bytes) {
  writeFileSync(join(mediaDirectory, name), bytes)
}

function approvedFixture() {
  const catalogue = [CATALOGUE.find(exercise => exercise.id === exerciseId)]
  const copy = {
    names: { [exerciseId]: 'Supino reto com barra' },
    descriptions: { [exerciseId]: 'Exercício realizado deitado no banco reto.' },
    instructions: { [exerciseId]: ['Flexione os cotovelos para baixar a barra.'] },
  }
  const card = exerciseTutorialCard(catalogue[0], copy)
  writeFile(videoName, video)
  writeFile(posterName, poster)
  return {
    catalogue,
    ...copy,
    index: { [exerciseId]: stem },
    reviews: {
      [stem]: {
        exerciseId,
        source: {
          fileId: 'fixture-source-bench-v2', modifiedAt: '2026-12-12T22:51:20Z', sha256: sha256('source clip'),
        },
        videoSha256: sha256(video), posterSha256: sha256(poster), cardSha256: sha256(JSON.stringify(card)),
      },
    },
  }
}

function problems(options) {
  return checkExerciseTutorials(mediaDirectory, options).join('\n')
}

beforeEach(() => {
  tempRoot = mkdtempSync(join(tmpdir(), 'check-exercise-tutorials-'))
  mediaDirectory = join(tempRoot, 'budboost-exercises')
  mkdirSync(mediaDirectory)
})

afterEach(() => rmSync(tempRoot, { force: true, recursive: true }))

describe('exercise tutorial approval', () => {
  it('validates the real published catalogue, review ledger and media bytes', () => {
    expect(checkExerciseTutorials(publishedDirectory)).toEqual([])
  })

  it.each(['source', 'mobile', 'web'])('accepts exact approved files in %s mode', mode => {
    const fixture = approvedFixture()
    if (mode === 'web') writeFile(manifest, JSON.stringify(fixture.index))
    expect(checkExerciseTutorials(mediaDirectory, { ...fixture, mode })).toEqual([])
  })

  it('requires review evidence for every new tutorial even with both media files in place', () => {
    const fixture = approvedFixture()
    expect(problems({ ...fixture, reviews: {} })).toMatch(/missing review/i)
    fixture.reviews[stem].source.sha256 = null
    expect(problems(fixture)).toMatch(/invalid tutorial review/i)
  })

  it.each([
    ['bad', 'bad-press'],
    [exerciseId, '0030-bench-press'],
    [exerciseId, `${exerciseId}-../../pending/bench`],
  ])('rejects invalid publication mapping %s → %s', (id, name) => {
    const fixture = approvedFixture()
    expect(problems({ ...fixture, index: { [id]: name } })).toMatch(/invalid/i)
  })

  it('rejects a well-formed ID absent from the exercise catalogue', () => {
    const fixture = approvedFixture()
    expect(problems({ ...fixture, catalogue: [] })).toMatch(/unknown|catalogue/i)
  })

  it('blocks publication when the approved cover is missing', () => {
    const fixture = approvedFixture()
    rmSync(join(mediaDirectory, posterName))
    const errors = problems(fixture)
    expect(errors).toMatch(/missing/i)
    expect(errors).toContain(posterName)
  })

  it.each([videoName, posterName])('rejects hash drift in the approved media file %s', name => {
    const fixture = approvedFixture()
    writeFile(name, Buffer.concat([name === videoName ? video : poster, Buffer.from([1])]))
    const errors = problems(fixture)
    expect(errors).toMatch(/sha-?256|hash|digest/i)
    expect(errors).toContain(name)
  })

  it.each([[videoName, 'videoSha256'], [posterName, 'posterSha256']])(
    'rejects bytes in %s that do not match its container even when the hash matches', (name, hashKey) => {
      const fixture = approvedFixture()
      const fakeFile = Buffer.from('not a published video or cover')
      writeFile(name, fakeFile)
      fixture.reviews[stem][hashKey] = sha256(fakeFile)
      const errors = problems(fixture)
      expect(errors).toMatch(/format|header|container|signature/i)
      expect(errors).toContain(name)
    },
  )

  it('invalidates the approval when the exercise instructions or equipment change', () => {
    const fixture = approvedFixture()
    const instructions = { [exerciseId]: ['Uma instrução diferente da que foi revisada.'] }
    expect(problems({ ...fixture, instructions })).toMatch(/catalogue card differs/i)
    const catalogue = [{ ...fixture.catalogue[0], eq: 'dumbbell' }]
    expect(problems({ ...fixture, catalogue })).toMatch(/catalogue card differs/i)
  })

  it.each([
    ['primary muscles', { primaries: ['triceps'] }],
    ['supporting muscles', { secondaries: ['triceps', 'biceps'] }],
    ['muscle weights', { muscleWeights: { chest: 0.75, 'front-delts': 0.4, triceps: 0.4, biceps: 0 } }],
  ])('invalidates the approval when the displayed %s change', (_label, overlay) => {
    const fixture = approvedFixture()
    const catalogue = [{ ...fixture.catalogue[0], ...overlay }]
    expect(problems({ ...fixture, catalogue })).toMatch(/catalogue card differs/i)
  })

  it('rejects assigning identical approved video bytes to two different exercises', () => {
    const fixture = approvedFixture()
    const secondId = '0030'
    const secondStem = '0030-close-grip-bench-press'
    const secondExercise = CATALOGUE.find(exercise => exercise.id === secondId)
    fixture.catalogue.push(secondExercise)
    fixture.index[secondId] = secondStem
    fixture.names[secondId] = 'Supino fechado com barra'
    fixture.descriptions[secondId] = 'Supino feito com as mãos mais próximas.'
    fixture.instructions[secondId] = ['Baixe a barra com controle.']
    const card = exerciseTutorialCard(secondExercise, fixture)
    const review = fixture.reviews[stem]
    fixture.reviews[secondStem] = { ...review, exerciseId: secondId,
      source: { ...review.source, fileId: 'fixture-source-close-grip' }, cardSha256: sha256(JSON.stringify(card)) }
    writeFile(`${secondStem}.mp4`, video)
    writeFile(`${secondStem}.webp`, poster)

    const errors = problems(fixture)
    expect(errors).toMatch(/video already assigned/i)
    expect(errors).toContain(secondId)
  })

  it('rejects a work-in-progress file in the published directory', () => {
    const fixture = approvedFixture()
    const extra = '0025-bench-press-draft.mp4'
    writeFile(extra, video)
    const errors = problems(fixture)
    expect(errors).toMatch(/unexpected|extra/i)
    expect(errors).toContain(extra)
  })

  it('rejects a media symlink even when the target bytes match the approved hash', () => {
    const fixture = approvedFixture()
    const target = join(tempRoot, 'matching-video.mp4')
    writeFileSync(target, video)
    rmSync(join(mediaDirectory, videoName))
    symlinkSync(target, join(mediaDirectory, videoName))
    const errors = problems(fixture)
    expect(errors).toMatch(/symlink|symbolic|regular file/i)
    expect(errors).toContain(videoName)
  })
})

describe('exercise tutorial manifests', () => {
  it.each(['source', 'mobile'])('rejects a generated web index in %s mode', mode => {
    const fixture = approvedFixture()
    writeFile(manifest, JSON.stringify(fixture.index))
    expect(problems({ ...fixture, mode })).toContain(manifest)
  })

  it('requires the web index to exist and match the approved mappings', () => {
    const fixture = approvedFixture()
    const web = { ...fixture, mode: 'web' }
    expect(problems(web)).toContain(manifest)
    writeFile(manifest, JSON.stringify({ [exerciseId]: `${exerciseId}-stale-tutorial` }))
    expect(problems(web)).toContain(manifest)
    writeFile(manifest, '{invalid JSON')
    expect(problems(web)).toContain(manifest)
  })

  it('only accepts missing or empty media directories when media is disabled', () => {
    expect(checkExerciseTutorials(mediaDirectory, { mode: 'disabled' })).toEqual([])
    expect(checkExerciseTutorials(join(tempRoot, 'not-created'), { mode: 'disabled' })).toEqual([])
    writeFile(videoName, video)
    expect(checkExerciseTutorials(mediaDirectory, { mode: 'disabled' })).not.toEqual([])
  })
})
