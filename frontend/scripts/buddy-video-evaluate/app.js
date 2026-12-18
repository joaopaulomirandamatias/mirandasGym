import { runReview } from './process.mjs'

const get = id => document.getElementById(id)
const references = get('references')
const videos = get('videos')
const run = get('run')
const cancel = get('cancel')
const status = get('status')
const results = get('results')
const download = get('download')
const progress = get('progress')
const rates = new Intl.NumberFormat('pt-BR', { style: 'percent', maximumFractionDigits: 1 })
const seconds = new Intl.NumberFormat('pt-BR', { maximumFractionDigits: 3 })
const rate = value => value == null ? 'Sem dados' : rates.format(value)
const count = (n, one, many) => n + ' ' + (n === 1 ? one : many)
const reasons = {
  cut: 'Corte na gravação', occlusion: 'Corpo encoberto', visibility: 'Baixa visibilidade', angle: 'Ângulo da câmera',
  incomplete: 'Movimento incompleto', multiple: 'Mais de uma pessoa', duration: 'Duração do vídeo',
}

// Only the benchmark's anonymous fields belong in the downloaded file.
const exportFields = [
  'exerciseId', 'samples', 'caseNumber', 'durationSeconds', 'reference', 'buddy',
  'status', 'reason', 'reps', 'start', 'peak', 'end',
]

let active = null

function discard() {
  const job = active
  active = null
  job?.abort()
  if (download.hasAttribute('href')) {
    URL.revokeObjectURL(download.href)
    download.removeAttribute('href')
  }
  results.hidden = true
  for (const field of results.querySelectorAll('dd, .result-text')) field.textContent = ''
  get('verification').classList.remove('notice')
  get('reason-rows').replaceChildren()
  get('error').textContent = ''
  get('progress-row').hidden = true
  progress.removeAttribute('value')
  get('percentage').textContent = ''
}

function selectionChanged() {
  discard()
  const refs = references.files.length
  const clips = videos.files.length
  get('references-count').textContent = count(refs, 'referência', 'referências')
  get('videos-count').textContent = count(clips, 'vídeo', 'vídeos')
  get('clear').disabled = !refs && !clips
  run.disabled = !refs || refs !== clips
  cancel.hidden = true
  status.textContent = !refs && !clips ? 'Selecione as referências e os vídeos.'
    : refs !== clips ? 'Escolha um vídeo para cada referência, em quantidades iguais.'
    : count(refs, 'caso selecionado.', 'casos selecionados.')
}

function clearBatch() {
  references.value = ''
  videos.value = ''
  selectionChanged()
}

function showProgress(job, { index, total, caseNumber, fraction }) {
  if (job !== active || ![caseNumber, index, total].every(n => Number.isSafeInteger(n) && n > 0) ||
      !Number.isFinite(fraction) || fraction < 0 || fraction > 1 || index > total) return
  const label = `Caso ${caseNumber} · Vídeo ${index} de ${total}`
  if (status.textContent !== label) status.textContent = label
  progress.value = (index - 1 + fraction) / total
  get('percentage').textContent = Math.floor(progress.value * 100) + '%'
}

function reasonCounts(counts) {
  return Object.entries(counts).map(([reason, n]) => reasons[reason] + ' (' + n + ')').join(', ')
}

function showRejections({ byReason, total, correct, correctReasons, reasonMatchRate, buddyReasons }) {
  get('reasons').hidden = !total
  if (!total) return
  const summary = correct
    ? `O Buddy recusou ${correct} de ${count(total, 'vídeo', 'vídeos')}. O motivo coincidiu em ${correctReasons} de ${count(correct, 'recusa', 'recusas')} (${rate(reasonMatchRate)}).`
    : 'O Buddy não recusou nenhum dos vídeos descartados na referência.'
  get('reason-match').textContent = summary + (byReason.occlusion
    ? ' Baixa visibilidade equivale a corpo encoberto na referência.' : '')
  const rows = get('reason-rows')
  for (const [key, label] of Object.entries(reasons)) {
    const group = byReason[key]
    if (!group) continue
    const row = rows.insertRow()
    const reason = document.createElement('th')
    reason.scope = 'row'
    reason.textContent = label
    if (buddyReasons[key]) {
      const detail = document.createElement('small')
      detail.textContent = 'Buddy · ' + reasonCounts(buddyReasons[key])
      reason.append(detail)
    }
    row.append(reason)
    row.insertCell().textContent = group.total
    row.insertCell().textContent = group.falseAccepts
  }
}

function showResults({ report, input, legacyCases }) {
  const { evaluable, expectedRejections: rejected, timing } = report
  const verification = get('verification')
  verification.classList.toggle('notice', legacyCases.length > 0)
  verification.textContent = legacyCases.length
    ? 'Referências antigas sem conferência de conteúdo. Confira manualmente ' +
      (legacyCases.length === 1 ? 'o caso ' : 'os casos ') + legacyCases.join(', ') + '.'
    : 'Todos os vídeos correspondem aos arquivos usados na marcação.'
  get('within').textContent = rate(evaluable.withinOneRate)
  get('within-detail').textContent = evaluable.total
    ? `${evaluable.withinOne} de ${count(evaluable.total, 'série avaliável', 'séries avaliáveis')}. ` +
      `Meta de ${rate(evaluable.targetRate)}.`
    : 'Nenhuma série avaliável na referência.'
  if (evaluable.total) {
    const reasons = evaluable.inconclusive ? ' Motivos do Buddy · ' + reasonCounts(evaluable.buddyReasons) + '.' : ''
    get('evaluable-reasons').textContent = `Resultados inconclusivos em séries avaliáveis · ${evaluable.inconclusive} de ${evaluable.total} (${rate(evaluable.inconclusiveRate)}).` + reasons
  }
  get('coverage').textContent = rate(timing.coverage)
  get('coverage-detail').textContent = timing.referenceReps
    ? `${timing.matched} de ${count(timing.referenceReps, 'repetição de referência', 'repetições de referência')} com marcações correspondentes. ` +
      `${count(timing.missed, 'repetição sem detecção', 'repetições sem detecção')}.`
    : 'Nenhuma repetição de referência.'
  get('precision').textContent = rate(timing.precision)
  get('precision-detail').textContent = timing.predictedReps
    ? `${timing.matched} de ${count(timing.predictedReps, 'detecção', 'detecções')} com correspondência na referência. ` +
      `${count(timing.extra, 'detecção extra', 'detecções extras')}.`
    : 'Nenhuma repetição detectada em séries avaliáveis.'
  get('false-rate').textContent = rate(rejected.falseAcceptRate)
  get('false-detail').textContent = rejected.total
    ? `O Buddy contou repetições em ${rejected.falseAccepts} de ${count(rejected.total, 'vídeo descartado', 'vídeos descartados')} na referência.`
    : 'Nenhum vídeo descartado na referência.'

  const errors = { ...timing.meanAbsoluteErrorSeconds, ...timing.meanAbsoluteDurationErrorSeconds }
  get('timing-info').textContent = timing.matched
    ? 'Diferença entre os tempos do Buddy e os da referência nas repetições correspondentes.'
    : 'Não há repetições correspondentes para comparar os tempos.'
  for (const phase of ['start', 'peak', 'end', 'up', 'down', 'total']) {
    get(phase).textContent = errors[phase] == null ? '–' : seconds.format(errors[phase]) + ' s'
  }
  showRejections(rejected)
  const json = new Blob([JSON.stringify(input, exportFields, 2)], { type: 'application/json' })
  download.href = URL.createObjectURL(json)
  results.hidden = false
  status.textContent = count(report.samples, 'caso processado.', 'casos processados.')
}

async function processBatch() {
  if (run.disabled || active) return
  discard()
  const job = new AbortController()
  active = job
  run.disabled = true
  cancel.hidden = false
  get('progress-row').hidden = false
  status.textContent = 'Conferindo as referências e os vídeos…'
  cancel.focus()

  try {
    const output = await runReview(references.files, videos.files, job.signal, update => showProgress(job, update))
    if (job !== active) return
    showResults(output)
    if (document.activeElement === cancel) get('results-title').focus()
  } catch (error) {
    if (job !== active) return
    status.textContent = 'Processamento interrompido.'
    get('error').textContent = error?.name === 'ReviewError'
      ? error.message : 'Não foi possível processar o lote. Confira os arquivos e tente novamente.'
  } finally {
    // An older task can settle after a selection change or a new run.
    if (job === active) {
      active = null
      run.disabled = false
      if (document.activeElement === cancel) run.focus()
      cancel.hidden = true
      get('progress-row').hidden = true
    }
  }
}

for (const input of [references, videos]) {
  get('pick-' + input.id).addEventListener('click', () => input.click())
  input.addEventListener('change', selectionChanged)
}
run.addEventListener('click', processBatch)
cancel.addEventListener('click', () => {
  selectionChanged()
  status.textContent = 'Processamento cancelado. Você pode usar os mesmos arquivos ou selecionar outros.'
  run.focus()
})
get('clear').addEventListener('click', () => {
  clearBatch()
  get('pick-references').focus()
})
window.addEventListener('pagehide', clearBatch)
clearBatch()
