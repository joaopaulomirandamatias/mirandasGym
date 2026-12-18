import { useId, useState } from 'react'
import { fmtNum } from '../lib/format.js'
import { PHONE_VIDEO_SEC } from '../lib/set-videos.js'
import { Button } from './ui.jsx'

function recordingTip(reason, pt) {
  switch (reason) {
    case 'multiple': return pt
      ? 'Outra pessoa pode ter aparecido no vídeo. Grave de novo com apenas você no quadro e evite reflexos no espelho.'
      : 'Someone else may have appeared in the video. Record again with only you in view and avoid reflections in mirrors.'
    case 'cut': return pt
      ? 'Pode ter havido um salto na imagem. Apoie a câmera e grave a série inteira sem pausas nem cortes.'
      : 'The video may have skipped. Keep the camera steady and record the whole set without pauses or cuts.'
    case 'visibility': return pt
      ? 'Parte do corpo pode ter ficado fora de vista. Mantenha a cabeça, o quadril, os cotovelos e as mãos visíveis até o fim.'
      : 'Part of your body may have been out of view. Keep your head, hips, elbows and hands visible throughout the set.'
    case 'angle': return pt
      ? 'Apoie a câmera de frente para o banco e mantenha a mesma posição durante a série.'
      : 'Place the camera in front of the bench and keep it still for the entire set.'
    case 'incomplete': return pt
      ? 'O Buddy não conseguiu acompanhar toda a série. Comece a gravar antes da subida e mostre a volta à posição inicial.'
      : 'Buddy could not follow the entire set. Start filming before lifting and include the full return to the starting position.'
    case 'duration': return pt ? 'Use um vídeo de até 60 segundos.' : 'Use a video up to 60 seconds long.'
    default: return pt
      ? 'O Buddy não conseguiu abrir a análise. Confira a conexão e tente novamente.'
      : 'Buddy could not start the review. Check your connection and try again.'
  }
}

// A ref can point at a different element later, and the same element can get a new clip.
export function captureTarget(ref) {
  const video = ref.current
  const src = video?.src
  return () => video && ref.current === video && video.src === src ? video : null
}

const withinClip = (video, start, end) => Number.isFinite(video.duration) &&
  start < video.duration && end <= video.duration + 0.001

// Discard partial counts, landmarks and any error details before updating the UI.
export function captureFeedback(data, target) {
  const { reason } = data
  if (data.status !== 'inconclusive' || !['multiple', 'cut', 'angle', 'visibility', 'incomplete', 'duration'].includes(reason)) {
    return { status: 'error' }
  }
  const feedback = { status: data.status, reason }
  const { start, end } = data.issue || {}
  const video = target()
  if (video && reason !== 'duration' &&
      Number.isFinite(start) && Number.isFinite(end) && start >= 0 && start <= end && end <= PHONE_VIDEO_SEC + 0.1 &&
      (!video.readyState || withinClip(video, start, end))) {
    feedback.issue = { start, end, target }
  }
  return feedback
}

export default function BuddyVideoCapture({ feedback, pt, label, pause, clear }) {
  const id = useId()
  const [failed, setFailed] = useState(false)
  const { status, reason, issue } = feedback
  const inconclusive = status === 'inconclusive'
  const inspect = () => {
    const video = issue.target()
    // No delayed seek on loadedmetadata: it could interrupt a retry or a different set.
    if (!video || video.error || video.readyState < 1 || !withinClip(video, issue.start, issue.end)) return setFailed(true)
    try {
      if (pause) pause()
      else video.pause()
      video.currentTime = issue.start
      video.scrollIntoView?.({ block: 'nearest' })
      setFailed(false)
    } catch { setFailed(true) }
  }
  return <>
    <div id={id} className="small" role="status" aria-atomic="true">
      {inconclusive && <div><strong>{label
        ? (pt ? 'Comparação inconclusiva' : 'Inconclusive comparison')
        : (pt ? 'Contagem inconclusiva' : 'Inconclusive count')}</strong></div>}
      {label && <strong>{label} · </strong>}
      {recordingTip(reason, pt)}
      {issue && issue.end > issue.start && <div className="dim">
        {pt ? 'Trecho para conferir' : 'Segment to check'} · {fmtNum(issue.start)}–{fmtNum(issue.end)} s
      </div>}
    </div>
    {issue && <Button type="button" variant="tinted" icon="clock" onClick={inspect} aria-describedby={id}
      style={{ textWrap: 'balance' }}>
      {label && label + ' · '}{pt ? 'Pausar em' : 'Pause at'} {fmtNum(issue.start)} s
    </Button>}
    {failed && <span className="small" role="alert">{pt
      ? 'Não foi possível abrir o trecho. Aguarde o carregamento do vídeo e tente de novo.'
      : 'Could not show the segment. Wait for the video to load and try again.'}</span>}
    {inconclusive && <Button type="button" size="sm" variant="ghost" onClick={clear}>
      {pt ? 'Descartar análise' : 'Clear review'}
    </Button>}
  </>
}
