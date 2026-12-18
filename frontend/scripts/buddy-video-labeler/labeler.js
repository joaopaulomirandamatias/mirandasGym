(() => {
  'use strict'
  const { reasons, caseId, isLong, revise, referenceFile, hashVideo, step } = globalThis.BuddyReference
  const byId = id => document.getElementById(id)
  const clip = byId('clip')
  const phases = ['start', 'peak', 'end']
  const format = time => time.toFixed(3).replace('.', ',') + ' s'
  let source = null
  let videoSha256 = null
  let generation = 0
  let duration = 0
  let reps = []
  let draft = {}
  let editing = -1
  let dirty = false
  let tick
  const pending = () => editing !== -1 || Object.keys(draft).length > 0

  function updateClock() {
    const time = clip.currentTime
    byId('now').textContent = format(time)
    byId('scrub').value = time
    byId('scrub').setAttribute('aria-valuetext', format(time))
  }

  function refresh() {
    updateClock()
    if (!clip.paused) tick = requestAnimationFrame(refresh)
  }

  function playState() {
    cancelAnimationFrame(tick)
    byId('play').textContent = clip.paused ? 'Reproduzir' : 'Pausar'
    refresh()
  }

  function seek(time) {
    if (!Number.isFinite(time) || time < 0 || time > duration) {
      byId('video-error').textContent = 'Informe um tempo entre 0 e ' + format(duration) + '.'
      return
    }
    byId('video-error').textContent = ''
    clip.pause()
    clip.currentTime = time
    updateClock()
    updatePhases()
  }

  function move(direction) {
    try {
      seek(step(clip.currentTime, byId('fps').valueAsNumber, direction, duration))
    } catch (error) {
      byId('video-error').textContent = error.message
    }
  }

  function updatePhases() {
    for (const [index, key] of phases.entries()) {
      const button = byId(key)
      const marked = draft[key] !== undefined
      button.disabled = clip.seeking || (index > 0 && draft[phases[index - 1]] === undefined)
      button.querySelector('span').textContent = marked ? format(draft[key]) : '–'
      button.classList.toggle('active', !marked && !button.disabled)
    }
  }

  function build() {
    const reject = byId('reject').checked
    if (!reject && pending()) throw new Error('Salve ou descarte a marcação em andamento.')
    if (!byId('case').value) throw new Error('Informe o número do caso.')
    return referenceFile({
      caseNumber: byId('case').value,
      durationSeconds: duration,
      videoSha256,
      reps,
      reason: reject ? byId('reason').value : undefined,
    })
  }

  function checkExport() {
    const checked = byId('checked')
    const download = byId('download')
    try {
      build()
      checked.disabled = false
      download.disabled = !checked.checked
      byId('hint').textContent = checked.checked
        ? 'O JSON inclui a referência e o identificador local do arquivo.'
        : 'Confira o caso antes de exportar.'
    } catch (error) {
      download.disabled = true
      checked.disabled = true
      byId('hint').textContent = duration ? error.message : 'Abra um vídeo para começar.'
    }
  }

  function changed() {
    dirty = true
    byId('checked').checked = false
    checkExport()
  }

  function updateDraft() {
    byId('draft-title').textContent = editing < 0 ? 'Repetição ' + (reps.length + 1) : 'Editar repetição ' + (editing + 1)
    byId('cancel').disabled = !pending()
    byId('cancel').textContent = editing < 0 ? 'Limpar' : 'Cancelar'
    byId('save').textContent = editing < 0 ? 'Adicionar repetição' : 'Salvar correção'
    byId('draft-error').textContent = ''
    byId('save').disabled = true
    if (draft.end !== undefined) {
      try {
        revise(reps, draft, editing, duration)
        byId('save').disabled = false
      } catch (error) {
        byId('draft-error').textContent = error.message
      }
    }
    for (const button of byId('rows').querySelectorAll('.edit, .remove')) button.disabled = pending()
    updatePhases()
  }

  function review() {
    const list = byId('rows')
    list.replaceChildren()
    byId('review').hidden = !reps.length
    byId('count').textContent = reps.length
    reps.forEach((rep, index) => {
      const item = byId('entry').content.firstElementChild.cloneNode(true)
      const label = 'repetição ' + (index + 1)
      item.querySelector('strong').textContent = 'Repetição ' + (index + 1)
      const edit = item.querySelector('.edit')
      const remove = item.querySelector('.remove')
      edit.setAttribute('aria-label', 'Editar ' + label)
      remove.setAttribute('aria-label', 'Remover ' + label)
      edit.onclick = () => {
        editing = index
        draft = { ...rep }
        seek(rep.start)
        updateDraft()
        changed()
        byId('cancel').focus()
      }
      remove.onclick = () => {
        if (!confirm('Remover a ' + label + '?')) return
        reps.splice(index, 1)
        resetDraft()
        changed()
        byId('start').focus()
      }
      item.querySelectorAll('.phases button').forEach((button, i) => {
        const time = rep[phases[i]]
        button.querySelector('span').textContent = format(time)
        button.setAttribute('aria-label', 'Rever ' + button.firstChild.textContent.toLowerCase() + ' da ' + label + ' em ' + format(time))
        button.onclick = () => seek(time)
      })
      list.append(item)
    })
  }

  function resetDraft() {
    editing = -1
    draft = {}
    review()
    updateDraft()
  }

  function updateMode() {
    const rejecting = byId('reject').checked
    byId('annotations').hidden = rejecting
    byId('rejection').hidden = !rejecting
    byId('reject-note').textContent = duration && isLong(duration)
      ? 'O vídeo ultrapassa 60 segundos e a tolerância de 0,1 s. Confirme a recusa por duração.'
      : 'A recusa substitui as marcações no JSON. Volte a Repetições para revê-las.'
  }

  function release() {
    // Web Crypto cannot cancel a digest. Invalidate every outstanding completion first.
    generation++
    videoSha256 = null
    if (source) URL.revokeObjectURL(source)
    source = null
    clip.pause()
    clip.removeAttribute('src')
    clip.load()
    cancelAnimationFrame(tick)
    duration = 0
    reps = []
    dirty = false
    byId('playback').disabled = byId('editor').disabled = true
    byId('loaded').hidden = true
    byId('preparing').hidden = true
    clip.hidden = false
    byId('empty').hidden = false
    byId('duration').textContent = '0,000 s'
    byId('file').value = byId('case').value = byId('jump').value = ''
    byId('case').removeAttribute('aria-invalid')
    byId('checked').checked = false
    byId('mark').disabled = false
    byId('mark').checked = true
    byId('reason').replaceChildren()
    byId('video-error').textContent = ''
    updateMode()
    resetDraft()
    playState()
    checkExport()
  }

  function fail() {
    release()
    byId('video-error').textContent = 'Não foi possível ler o vídeo ou sua duração. Verifique o arquivo e o formato.'
  }

  async function loadFile() {
    const file = byId('file').files[0]
    byId('file').value = ''
    if (!file || (dirty && !confirm('Trocar o vídeo e descartar as marcações atuais?'))) return
    release()
    const current = generation
    byId('loaded').hidden = false
    byId('empty').hidden = true
    byId('preparing').hidden = false
    clip.hidden = true
    let hash
    try {
      hash = await hashVideo(file)
    } catch (error) {
      if (current !== generation) return
      release()
      byId('video-error').textContent = error.message
      return
    }
    if (current !== generation) return
    source = URL.createObjectURL(file)
    videoSha256 = hash
    byId('preparing').hidden = true
    clip.hidden = false
    clip.src = source
  }

  clip.onloadedmetadata = () => {
    if (!source || !videoSha256 || clip.currentSrc !== source) return
    if (!clip.videoWidth || !clip.videoHeight || !Number.isFinite(clip.duration) || clip.duration <= 0) return fail()
    duration = clip.duration
    const long = isLong(duration)
    byId('duration').textContent = format(duration)
    byId('scrub').max = byId('jump').max = duration
    byId('playback').disabled = byId('editor').disabled = false
    clip.playbackRate = Number(byId('speed').value)
    byId('mark').disabled = long
    if (long) byId('reject').checked = true
    const reason = byId('reason')
    reason.replaceChildren()
    for (const [key, text] of Object.entries({ '': 'Selecione um motivo', ...reasons })) {
      if (key && long !== (key === 'duration')) continue
      const option = document.createElement('option')
      option.value = key
      option.textContent = text
      reason.append(option)
    }
    updateMode()
    updateDraft()
    checkExport()
    byId('case').focus({ preventScroll: true })
  }
  clip.onerror = () => { if (source && clip.error) fail() }
  clip.onplay = clip.onpause = playState
  clip.onseeked = () => { updateClock(); updatePhases() }
  byId('play').onclick = async () => {
    if (!clip.paused) return clip.pause()
    try { await clip.play() }
    catch (error) {
      if (source && error.name !== 'AbortError') byId('video-error').textContent = 'Não foi possível reproduzir o vídeo.'
    }
  }
  byId('speed').onchange = event => { clip.playbackRate = Number(event.target.value) }
  byId('scrub').oninput = event => seek(event.target.valueAsNumber)
  byId('go').onclick = () => seek(byId('jump').valueAsNumber)
  byId('jump').onkeydown = event => { if (event.key === 'Enter') byId('go').click() }
  byId('prev').onclick = () => move(-1)
  byId('next').onclick = () => move(1)
  byId('open').onclick = byId('change').onclick = () => byId('file').click()
  byId('file').onchange = loadFile
  byId('close').onclick = () => {
    if (dirty && !confirm('Fechar o vídeo e descartar as marcações atuais?')) return
    release()
    byId('open').focus()
  }
  byId('case').oninput = () => {
    const field = byId('case')
    try { caseId(field.value); field.removeAttribute('aria-invalid') }
    catch { field.setAttribute('aria-invalid', 'true') }
    changed()
  }
  byId('mark').onchange = byId('reject').onchange = () => { updateMode(); changed() }
  byId('reason').onchange = changed
  for (const key of phases) {
    byId(key).onclick = () => {
      if (clip.seeking || !duration) return
      clip.pause()
      draft[key] = Math.min(duration, Number(clip.currentTime.toFixed(6)))
      updateDraft()
      changed()
    }
  }
  byId('save').onclick = () => {
    reps = revise(reps, draft, editing, duration)
    resetDraft()
    changed()
    byId('start').focus()
  }
  byId('cancel').onclick = () => { resetDraft(); changed(); byId('start').focus() }
  byId('checked').onchange = checkExport
  byId('download').onclick = () => {
    if (!source || !duration || !videoSha256 || !byId('checked').checked) return
    const file = build()
    const blob = new Blob([JSON.stringify(file, null, 2) + '\n'], { type: 'application/json' })
    const link = document.createElement('a')
    link.href = URL.createObjectURL(blob)
    link.download = 'budboost-0405-caso-' + file.samples[0].caseNumber + '.json'
    link.click()
    setTimeout(() => URL.revokeObjectURL(link.href), 1000)
    dirty = false
    byId('hint').textContent = 'Confira o arquivo na pasta de downloads antes de fechar o vídeo.'
  }
  window.addEventListener('pagehide', release)
  window.addEventListener('beforeunload', event => {
    if (dirty) { event.preventDefault(); event.returnValue = true }
  })
  release()
})()
