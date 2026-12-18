import { useEffect, useRef, useState } from 'react'
import { getLang, t, useLang } from '../lib/i18n.js'
import { fmtNum } from '../lib/format.js'
import { reviewPress } from '../lib/buddy-video.js'
import { compareTempo } from '../lib/buddy-video-tempo.js'
import { playSegments } from '../lib/buddy-video-playback.js'
import BuddyVideoCapture, { captureFeedback, captureTarget } from './BuddyVideoCapture.jsx'
import { Button } from './ui.jsx'

// Lives with the two players. Never cache a partial result, points or choices in the workout.
export function usePairReview(refs, setPaused) {
  const active = useRef(null)
  const cancelPlayback = useRef(null)
  const [progress, setProgress] = useState(null)
  const [issue, setIssue] = useState(null)
  const [result, setResult] = useState(null)
  const [points, setPoints] = useState(false)
  const [playing, setPlaying] = useState(false)
  const [playError, setPlayError] = useState(false)
  useEffect(() => () => {
    active.current?.abort()
    cancelPlayback.current?.()
  }, [])

  const stop = () => {
    cancelPlayback.current?.()
    cancelPlayback.current = null
    setPlaying(false)
    setPlayError(false)
  }
  const pause = () => {
    stop()
    refs.forEach(ref => ref.current?.pause())
    setPaused(true)
  }
  const clear = () => {
    active.current?.abort()
    active.current = null
    pause()
    setProgress(null)
    setIssue(null)
    setPoints(false)
    setResult(null)
  }
  const start = async () => {
    if (active.current) return
    clear()
    const controller = new AbortController()
    const { signal } = controller
    active.current = controller
    const sets = []
    const targets = refs.map(captureTarget)
    const current = () => !signal.aborted && targets.every(target => target())
    try {
      // One decoder and worker at a time, including on a phone.
      for (const [side, target] of targets.entries()) {
        if (!current()) return
        const update = fraction => { if (current()) setProgress({ side, fraction }) }
        update(0)
        const data = await reviewPress(target().src, signal, update)
        if (!current()) return
        if (data.status !== 'ok') {
          setIssue({ side, ...captureFeedback(data, target) })
          return
        }
        sets.push(data)
      }
      const tempo = compareTempo(sets[0].reps, sets[1].reps)
      if (tempo) setResult({ sets, tempo })
      else setIssue({})
    } catch {
      if (current()) setIssue({ side: sets.length })
    } finally {
      if (!signal.aborted) {
        active.current = null
        setProgress(null)
      }
    }
  }
  const play = indices => {
    stop()
    setPlaying(true)
    setPaused(false)
    const videos = refs.map(ref => ref.current)
    videos[0]?.scrollIntoView?.({ block: 'nearest' })
    cancelPlayback.current = playSegments(videos, result.sets.map((s, i) => s.reps[indices[i]]), status => {
      setPlayError(status === 'error')
      setPaused(true)
      setPlaying(false)
    })
  }
  const togglePoints = () => {
    if (!points) refs[0].current?.scrollIntoView?.({ block: 'nearest' })
    setPoints(!points)
  }
  return { busy: progress !== null, progress, result, issue, start, clear, points, togglePoints, play, pause, stop, playing, playError }
}

function TimeTable({ tempo: { recent, previous, delta }, labels, pt }) {
  const times = [recent, previous]
  const difference = Math.round(Math.abs(delta.down) * 10) / 10
  const rows = [
    ['count', pt ? 'Repetições' : 'Reps'],
    ['up', pt ? 'Subida' : 'Up'],
    ['down', pt ? 'Descida' : 'Down'],
    ['total', pt ? 'Ciclo completo' : 'Full rep'],
    ['spread', pt ? 'Variação' : 'Range'],
  ]
  return <>
    <div role="status" className="small fv-delta">
      {difference === 0
        ? (pt ? 'A descida teve duração semelhante nas duas séries.' : 'Lowering time was similar in both sets.')
        : pt ? <>Na série recente, a descida levou <b>{fmtNum(difference)} s {delta.down > 0 ? 'a mais' : 'a menos'}</b>.</>
          : <>Lowering took <b>{fmtNum(difference)} s {delta.down > 0 ? 'longer' : 'less'}</b> in the recent set.</>}
    </div>
    <table className="fv-times small">
      <thead><tr><th scope="col">{pt ? 'Série' : 'Set'}</th>{labels.map(label => <th key={label} scope="col">{label}</th>)}</tr></thead>
      <tbody>{rows.map(([field, title]) => <tr key={field}>
        <th scope="row">{title}</th>
        {times.map((s, i) => <td key={i}>{s[field] === null ? '–' : field === 'count' ? s.count : fmtNum(s[field]) + ' s'}</td>)}
      </tr>)}</tbody>
    </table>
    <div className="small dim">{pt
      ? 'Tempos estimados pela mediana das repetições completas. A variação é a diferença entre a mais longa e a mais curta, a partir de 3 repetições.'
      : 'Estimated median times for full reps. Range is the difference between the longest and shortest rep, shown for 3 or more reps.'}</div>
  </>
}

function PairResults({ review, pt, labels }) {
  const [indices, setIndices] = useState([0, 0])
  const { sets, tempo } = review.result
  return <>
    <div className="fv-choices">{sets.map(({ reps }, i) => <label key={i} className="small">
      {labels[i]}
      <select value={indices[i]} disabled={review.playing} onChange={e =>
        setIndices(indices.map((v, j) => i === j ? Number(e.target.value) : v))}>
        {reps.map((rep, j) => <option key={rep.start} value={j}>{pt ? 'Repetição' : 'Rep'} {j + 1}</option>)}
      </select>
    </label>)}</div>
    <Button size="sm" icon="play" variant="tinted" disabled={review.playing} onClick={() => review.play(indices)}>
      {pt ? 'Rever juntas' : 'Replay together'}
    </Button>
    {review.playError && <span className="small" role="alert">{pt
      ? 'Não foi possível reproduzir os dois trechos. Tente novamente.'
      : 'Could not play both segments. Try again.'}</span>}
    {sets.every(s => s.frames?.length) && <button type="button" className={'chip nocap' + (review.points ? ' on' : '')}
      aria-pressed={review.points} onClick={review.togglePoints}>
      {pt ? 'Mostrar pontos nos vídeos' : 'Show points on both videos'}
    </button>}
    <TimeTable tempo={tempo} labels={labels} pt={pt} />
    <Button size="sm" variant="ghost" onClick={review.clear}>{pt ? 'Descartar análise' : 'Clear review'}</Button>
  </>
}

export function BuddyVideoCompare({ review, different }) {
  useLang()
  const pt = getLang().startsWith('pt')
  const [confirmed, setConfirmed] = useState(false)
  const labels = pt ? ['Recente', 'Anterior'] : ['Recent', 'Previous']
  const { issue, progress } = review
  if (!different) return <p className="small dim">{pt
    ? 'Para comparar o ritmo com o Buddy, escolha vídeos diferentes de dois treinos.'
    : 'To compare tempo with Buddy, select different videos from two workouts.'}</p>
  return <section className="fv-buddy fv-pair">
    <div className="row"><img width="32" height="36" alt="" src={import.meta.env.BASE_URL + 'buddy.webp'} />
      <strong>{pt ? 'Ritmo das séries' : 'Set tempo'}</strong>
    </div>
    {progress ? <>
      <span role="status" className="small">{pt ? 'Analisando vídeo' : 'Reviewing video'} {progress.side + 1}/2 · {labels[progress.side]}</span>
      <progress aria-label={pt ? 'Análise dos vídeos' : 'Video review'} value={progress.side + progress.fraction} max="2" />
      <Button size="sm" onClick={review.clear}>{t('Cancel')}</Button>
    </> : review.result ? <PairResults review={review} pt={pt} labels={labels} /> : <>
      {issue && <BuddyVideoCapture feedback={issue} pt={pt} label={labels[issue.side]} pause={review.pause} clear={review.clear} />}
      <div className="small dim">{pt
        ? 'Piloto para maiores de 18 anos. O Buddy compara os tempos no aparelho, sem usar créditos. Ao fechar, a análise é descartada.'
        : 'Pilot for adults 18+. Buddy compares times on this device without using credits. Closing clears the review.'}</div>
      <label className="fv-confirm small">
        <input type="checkbox" checked={confirmed} onChange={e => setConfirmed(e.target.checked)} />
        {pt ? 'Os dois vídeos mostram o desenvolvimento sentado com halteres, de frente e com o mesmo enquadramento.'
          : 'Both videos show a seated dumbbell press from the front with the same framing.'}
      </label>
      <Button size="sm" variant="tinted" disabled={!confirmed} onClick={review.start}>
        {pt ? 'Comparar com o Buddy' : 'Compare with Buddy'}
      </Button>
    </>}
  </section>
}
