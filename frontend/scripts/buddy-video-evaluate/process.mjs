import { reviewPress } from '../../src/lib/buddy-video.js'
import { PHONE_VIDEO_SEC } from '../../src/lib/set-videos.js'
import { readReference, evaluateBuddyVideo } from './benchmark.mjs'

class ReviewError extends Error {
  name = 'ReviewError'
}

const maxReferenceBytes = 128 * 1024
const maxVideoBytes = 128 * 1024 * 1024

async function loadReferences(files, signal) {
  const references = new Map()
  for (const [i, file] of Array.from(files).entries()) {
    signal.throwIfAborted()
    let sample
    try {
      if (file.size <= maxReferenceBytes) sample = readReference(JSON.parse(await file.text()))
    } catch {
      // Never pass the JSON parser's input or the local name through to the UI.
    }
    if (!sample) throw new ReviewError('Referência ' + (i + 1) + ' inválida. Use um JSON por caso, exportado pelo marcador do exercício 0405.')
    if (references.has(sample.caseNumber)) throw new ReviewError('Referência repetida para o caso ' + sample.caseNumber + '.')
    references.set(sample.caseNumber, sample)
  }
  return references
}

function pairVideos(files, references) {
  const clips = new Map()
  for (const file of files) {
    const match = /^(\d+)\.[a-z0-9]+$/i.exec(file.name)
    const id = match && Number(match[1])
    if (!id || !references.has(id) || !Number.isSafeInteger(file.size) || file.size < 1) {
      throw new ReviewError('Confira os vídeos. Use o número de cada caso como nome do arquivo, por exemplo 7.mp4.')
    }
    if (clips.has(id)) throw new ReviewError('Há dois vídeos para o caso ' + id + '.')
    if (file.size > maxVideoBytes) throw new ReviewError('O vídeo do caso ' + id + ' excede o limite de 128 MiB.')
    clips.set(id, file)
  }
  return clips
}

// File reads and Web Crypto cannot be interrupted mid-call. Serialize even across a
// cancellation followed by an immediate restart, retaining only a completion signal.
let previousRead = Promise.resolve()
function videoDigest(file, signal) {
  const hash = previousRead.then(async () => {
    signal.throwIfAborted()
    const bytes = await file.arrayBuffer()
    signal.throwIfAborted()
    const digest = await crypto.subtle.digest('SHA-256', bytes)
    signal.throwIfAborted()
    return Array.from(new Uint8Array(digest), n => n.toString(16).padStart(2, '0')).join('')
  })
  previousRead = hash.then(() => {}, () => {})
  return hash
}

// Check the entire batch before the first model invocation. Legacy clips still
// participate in duplicate detection, but only the reviewer can confirm the pair.
async function checkPairs(references, clips, signal) {
  const seen = new Map()
  const legacyCases = []
  for (const [id, reference] of references) {
    let hash
    try {
      hash = await videoDigest(clips.get(id), signal)
    } catch {
      signal.throwIfAborted()
      throw new ReviewError('Não foi possível conferir o conteúdo do vídeo do caso ' + id + '. Selecione os arquivos novamente.')
    }
    if (seen.has(hash)) throw new ReviewError('Os casos ' + seen.get(hash) + ' e ' + id + ' usam o mesmo vídeo.')
    seen.set(hash, id)
    if (!reference.videoSha256) legacyCases.push(id)
    else if (reference.videoSha256 !== hash) {
      throw new ReviewError('O vídeo do caso ' + id + ' difere do arquivo usado na marcação. Selecione a gravação original.')
    }
  }
  return legacyCases
}

async function predict(file, sample, signal, update) {
  const url = URL.createObjectURL(file)
  const { caseNumber, durationSeconds } = sample
  try {
    let matched = false
    const result = await reviewPress(url, signal, update, seconds => {
      const limit = PHONE_VIDEO_SEC + 0.1
      if (Math.abs(seconds - durationSeconds) > 0.05 || (seconds > limit) !== (durationSeconds > limit)) {
        throw new ReviewError('A duração do vídeo do caso ' + caseNumber + ' difere da referência. Verifique se é a mesma gravação.')
      }
      matched = true
    })
    signal.throwIfAborted()
    if (!matched) throw new ReviewError('Não foi possível ler a duração ou a imagem do caso ' + caseNumber + '.')
    // Discard ephemeral issue intervals just like frames, landmarks and file metadata.
    if (result.status === 'inconclusive') return { status: result.status, reason: result.reason, reps: [] }
    if (result.status !== 'ok') throw new Error()
    return { status: 'ok', reps: result.reps.map(({ start, peak, end }) => ({ start, peak, end })) }
  } catch (error) {
    signal.throwIfAborted()
    if (error instanceof ReviewError) throw error
    throw new ReviewError('Falha ao analisar o caso ' + caseNumber + '. Confira o formato do vídeo e a instalação do modelo. O lote foi interrompido.')
  } finally {
    URL.revokeObjectURL(url)
  }
}

export async function runReview(referenceFiles, videoFiles, signal, onProgress) {
  signal.throwIfAborted()
  if (!referenceFiles.length || videoFiles.length !== referenceFiles.length) {
    throw new ReviewError('Selecione uma referência e um vídeo para cada caso.')
  }
  const references = await loadReferences(referenceFiles, signal)
  signal.throwIfAborted()
  const clips = pairVideos(videoFiles, references)
  const legacyCases = await checkPairs(references, clips, signal)
  const input = { exerciseId: '0405', samples: [] }
  for (const [caseNumber, reference] of references) {
    signal.throwIfAborted()
    const index = input.samples.length + 1
    const update = fraction => {
      if (!signal.aborted) onProgress({ index, total: references.size, caseNumber, fraction })
    }
    update(0)
    const buddy = await predict(clips.get(caseNumber), reference, signal, update)
    signal.throwIfAborted()
    input.samples.push({ caseNumber, durationSeconds: reference.durationSeconds, reference: reference.reference, buddy })
    update(1)
  }
  return { input, report: evaluateBuddyVideo(input), legacyCases }
}
