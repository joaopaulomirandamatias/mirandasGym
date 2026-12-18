// A classic local script works in file:// without an HTTP server or ES module imports.
globalThis.BuddyReference = (() => {
  const reasons = Object.freeze({
    cut: 'Corte na gravação',
    occlusion: 'Parte do movimento encoberta',
    angle: 'Ângulo inadequado',
    incomplete: 'Movimento incompleto',
    multiple: 'Mais de uma pessoa',
    duration: 'Duração acima do limite',
  })
  // Same tolerance as check-buddy-video-benchmark.mjs. Contract tests check PHONE_VIDEO_SEC.
  const limit = 60.1
  const phases = ['start', 'peak', 'end']

  function caseId(value) {
    const number = typeof value === 'string' && /^[1-9]\d*$/.test(value) ? Number(value) : value
    if (!Number.isSafeInteger(number) || number <= 0) {
      throw new Error('Use um número de caso inteiro e positivo, sem zeros à esquerda.')
    }
    return number
  }

  function isLong(duration) {
    if (!Number.isFinite(duration) || duration <= 0) throw new Error('Abra um vídeo com duração conhecida.')
    return duration > limit
  }

  function validate(reps, duration) {
    if (isLong(duration)) throw new Error('Recuse o caso por duração acima do limite.')
    if (!Array.isArray(reps) || !reps.length) throw new Error('Adicione uma repetição ou recuse o caso.')
    let lastEnd = 0
    return reps.map(rep => {
      if (!phases.every(key => Number.isFinite(rep?.[key]))) throw new Error('Marque início, pico e fim.')
      const { start, peak, end } = rep
      if (!(start < peak && peak < end)) throw new Error('O pico deve ficar entre o início e o fim.')
      if (start < 0 || end > duration) throw new Error('As três marcações devem ficar dentro do vídeo.')
      if (start < lastEnd) throw new Error('Duas repetições se sobrepõem. Confira os tempos.')
      lastEnd = end
      return { start, peak, end }
    })
  }

  function revise(reps, draft, editIndex, duration) {
    const next = reps.filter((_, index) => index !== editIndex)
    next.push(draft)
    return validate(next.sort((a, b) => a.start - b.start), duration)
  }

  function referenceFile({ caseNumber, durationSeconds, reps, reason }) {
    const number = caseId(caseNumber)
    const long = isLong(durationSeconds)
    if (long !== (reason === 'duration')) throw new Error('Confira o motivo da recusa e a duração do vídeo.')
    let reference
    if (reason === undefined) {
      reference = { status: 'ok', reps: validate(reps, durationSeconds) }
    } else {
      if (typeof reason !== 'string' || !Object.hasOwn(reasons, reason)) throw new Error('Escolha o motivo da recusa.')
      reference = { status: 'reject', reason }
    }
    // Whitelist fields at every level. A reference never invents a Buddy prediction.
    return { exerciseId: '0405', samples: [{ caseNumber: number, durationSeconds, reference }] }
  }

  function step(seconds, fps, direction, duration) {
    if (!Number.isFinite(fps) || fps < 1 || fps > 240) throw new Error('Use uma taxa entre 1 e 240 quadros por segundo.')
    return Math.max(0, Math.min(duration, seconds + direction / fps))
  }

  return Object.freeze({ reasons, caseId, isLong, revise, referenceFile, step })
})()
