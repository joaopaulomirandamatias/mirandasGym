import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { getLang, t, useLang } from '../lib/i18n.js'
import { fmtNum } from '../lib/format.js'
import { reviewPress } from '../lib/buddy-video.js'
import { setTempo } from '../lib/buddy-video-tempo.js'
import { tutorialMedia } from '../lib/exercise-tutorials.js'
import { Button } from './ui.jsx'
import Icon from './Icon.jsx'
import BuddyPoseOverlay from './BuddyPoseOverlay.jsx'

export function recordingTip(reason, pt) {
  switch (reason) {
    case 'visibility': return pt
      ? 'Grave só uma pessoa. Mantenha cabeça, quadril, cotovelos e mãos no quadro até o fim.'
      : 'Film one person. Keep your head, hips, elbows and hands in view throughout.'
    case 'angle': return pt
      ? 'Apoie a câmera de frente para o banco e mantenha a mesma posição durante a série.'
      : 'Place the camera in front of the bench and keep it still for the entire set.'
    case 'incomplete': return pt
      ? 'Comece a gravar antes da subida e mostre a volta à posição inicial, sem cortes.'
      : 'Start filming before lifting and include the full return to the starting position without cuts.'
    case 'duration': return pt ? 'Use um vídeo de até 60 segundos.' : 'Use a video up to 60 seconds long.'
    default: return pt
      ? 'O Buddy não conseguiu abrir a análise. Confira a conexão e tente novamente.'
      : 'Buddy could not start the review. Check your connection and try again.'
  }
}

function PressResults({ reps, frames, player, pt }) {
  const [selected, setSelected] = useState(null)
  const [showPoints, setShowPoints] = useState(false)
  const demo = useRef(null)
  const longest = Math.max(...reps.map(rep => rep.end - rep.start))
  const tempo = reps.length > 1 && setTempo(reps)
  const reference = tutorialMedia('0405')
  useEffect(() => {
    const video = player.current
    if (!video || !selected) return
    const stop = () => {
      if (video.currentTime >= selected.end || video.currentTime < selected.start - 0.1) {
        video.pause()
        setSelected(null)
      }
    }
    video.addEventListener('timeupdate', stop)
    return () => video.removeEventListener('timeupdate', stop)
  }, [player, selected])

  const play = rep => {
    const video = player.current
    if (!video) return
    demo.current?.pause()
    video.currentTime = rep.start
    setSelected(rep)
    video.play()?.catch(() => setSelected(null))
    video.scrollIntoView?.({ block: 'nearest' })
  }
  return <>
    <strong role="status">{pt ? 'Repetições identificadas' : 'Reps detected'} · {reps.length}</strong>
    {tempo && <div className="small">{pt ? 'Tempo por repetição (mediana)' : 'Time per rep (median)'} · {fmtNum(tempo.total)} s</div>}
    <div className="small dim">{pt
      ? 'Toque para rever cada trecho. Os tempos são aproximados e a contagem inclui apenas os movimentos completos que o Buddy identificou.'
      : 'Tap to replay a segment. Times are estimates. Only detected full movements count.'}</div>
    {frames?.length > 0 && <>
      <button type="button" className={'chip nocap' + (showPoints ? ' on' : '')} aria-pressed={showPoints}
        onClick={() => {
          if (!showPoints) player.current?.scrollIntoView?.({ block: 'nearest' })
          setShowPoints(!showPoints)
        }}>
        {pt ? 'Mostrar pontos no vídeo' : 'Show points on video'}
      </button>
      {showPoints && player.current?.parentElement && createPortal(
        <BuddyPoseOverlay player={player} frames={frames} />, player.current.parentElement
      )}
      {showPoints && <span className="small dim">{pt
        ? 'Os pontos estimam o movimento. Eles desaparecem quando o Buddy perde a referência.'
        : 'The points estimate motion. They disappear when Buddy loses track.'}</span>}
    </>}
    <ol className="fv-reps">
      {reps.map((rep, i) => <li key={rep.start}>
        <button type="button" aria-pressed={selected === rep} onClick={() => play(rep)}>
          <Icon name="play" />
          <span>
            <b>{pt ? 'Repetição' : 'Rep'} {i + 1} · {fmtNum(rep.start)}–{fmtNum(rep.end)} s</b>
            <span className="small">{pt ? 'Subida' : 'Up'} {fmtNum(rep.peak - rep.start)} s · {pt ? 'Descida' : 'Down'} {fmtNum(rep.end - rep.peak)} s</span>
            {reps.length > 1 && <span className="fv-tempo" aria-hidden="true">
              <span style={{ width: (rep.peak - rep.start) / longest * 100 + '%' }} />
              <span style={{ width: (rep.end - rep.peak) / longest * 100 + '%' }} />
            </span>}
          </span>
        </button>
      </li>)}
    </ol>
    {reference && <details className="fv-reference" onToggle={e => {
      if (!e.currentTarget.open) demo.current?.pause()
    }}>
      <summary>{pt ? 'Ver demonstração do exercício' : 'Watch the exercise demo'}</summary>
      <video ref={demo} controls playsInline muted preload="none" aria-label={pt ? 'Desenvolvimento sentado com halteres' : 'Seated dumbbell press'}
        onPlay={() => { player.current?.pause(); setSelected(null) }}
        src={reference + '.mp4'} />
    </details>}
  </>
}

export default function BuddyVideoReview({ url, player }) {
  useLang()
  const pt = getLang().startsWith('pt')
  const [progress, setProgress] = useState(null)
  const [result, setResult] = useState(null)
  const current = useRef(null)
  useEffect(() => () => current.current?.abort(), [])
  const cancel = () => {
    current.current?.abort()
    current.current = null
    setProgress(null)
  }
  const start = async () => {
    if (current.current) return
    const controller = new AbortController()
    current.current = controller
    player.current?.pause()
    setProgress(0)
    setResult(null)
    try {
      const review = await reviewPress(url, controller.signal, setProgress)
      if (!controller.signal.aborted) setResult(review)
    } catch {
      if (!controller.signal.aborted) setResult({ status: 'error' })
    } finally {
      if (!controller.signal.aborted) {
        current.current = null
        setProgress(null)
      }
    }
  }
  return <section className="fv-buddy">
    <div className="row"><img width="32" height="36" alt="" src={import.meta.env.BASE_URL + 'buddy.webp'} />
      <strong>{pt ? 'Revisão com o Buddy' : 'Review with Buddy'}</strong>
    </div>
    {progress !== null ? <>
      <div role="status" className="small">{progress === 0
        ? (pt ? 'Preparando a análise…' : 'Preparing review…')
        : (pt ? 'Analisando a série…' : 'Reviewing the set…')}</div>
      <progress aria-label={pt ? 'Análise da série' : 'Set review'} value={progress} max="1" />
      <Button size="sm" onClick={cancel}>{t('Cancel')}</Button>
    </> : <>
      {result?.status === 'ok'
        ? <PressResults pt={pt} player={player} reps={result.reps} frames={result.frames} />
        : <>
          {result && <div className="small" role="status">
            {result.status === 'inconclusive' && <strong>{pt ? 'Contagem inconclusiva. ' : 'Inconclusive count. '}</strong>}
            {recordingTip(result.reason, pt)}
          </div>}
          <div className="small dim">{pt
            ? 'Piloto para maiores de 18 anos. O Buddy analisa esta série no aparelho, sem gastar créditos. A análise é descartada ao fechar o vídeo.'
            : 'Pilot for adults 18+. Buddy reviews this set on your device without using credits. Closing the video clears the review.'}</div>
          {result?.status !== 'inconclusive' && <Button size="sm" variant="tinted" onClick={start}>
            {pt ? 'Analisar repetições' : 'Analyze reps'}
          </Button>}
        </>}
    </>}
  </section>
}
