import { useEffect, useId, useRef, useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { useStore } from '../store/useStore.js'
import Icon from '../components/Icon.jsx'
import { Button } from '../components/ui.jsx'
import { startBuiltSession } from '../sheets.jsx'
import { ADAPT_MINUTES, adaptWorkout } from '../lib/adapt-workout.js'
import { ACC_V, ALL_EQUIPMENT, activeProfile } from '../lib/equipment.js'
import { daySessionsStatus } from '../lib/day-sessions.js'
import { exUnitOf, viewEntry } from '../lib/ex-unit.js'
import { nextTrainingDay, setLabel } from '../lib/history.js'
import { exOr } from '../lib/exercises.js'
import { exerciseNameFor, t } from '../lib/i18n.js'
import { todayISO } from '../lib/format.js'
import { speedUnitOf } from '../lib/speed.js'
import { isWarmupRow } from '../lib/workout-model.js'

const BODYWEIGHT = { accV: ACC_V, equipment: [] }
const exerciseName = id => id ? exerciseNameFor(exOr(id)) : 'Exercício desconhecido'
const omission = {
  equipment: 'Equipamento indisponível e sem uma alternativa compatível.',
  missing: 'Exercício indisponível no catálogo desta conta.',
  time: 'Ficou de fora para caber no tempo.'
}

function preferredRoutine(S, iso) {
  const today = daySessionsStatus(S, iso).find(session => !session.done && session.routines.some(routine => routine.ex?.length))
  return today?.routines.find(routine => routine.ex?.length)?.id || nextTrainingDay(S, iso)?.routines.find(routine => routine.ex?.length)?.id
}

function selectProfile(S, mode, selected) {
  if (mode === 'bodyweight') return BODYWEIGHT
  if (mode === 'custom') return { ...BODYWEIGHT, equipment: selected }
  if (mode.startsWith('profile:')) return S.equipProfiles?.find(profile => profile.id === mode.slice(8)) || BODYWEIGHT
  return null
}

function toggleEquipment(selected, eq, checked) {
  if (checked) return Array.from(new Set([...selected, eq, ...(eq === 'adjustable bench' ? ['bench'] : [])]))
  return selected.filter(value => value !== eq && (eq !== 'bench' || value !== 'adjustable bench'))
}

function lineOf(S, item) {
  const id = item.cfg.id
  const entry = viewEntry(S, { ...item.entry, id })
  const warm = entry.sets.filter(isWarmupRow).length
  const work = entry.sets.filter(row => !isWarmupRow(row)).map(row => setLabel(id, row, entry.target, speedUnitOf(S), exUnitOf(S, id)))
  const label = work.length > 1 && work.every(text => text === work[0]) ? `${work.length} × ${work[0]}` : work.join(' · ')
  const largest = Math.max(0, ...item.rests)
  const smallest = Math.min(...item.rests)
  const pause = largest > 0 ? `${smallest === largest ? largest : `${smallest}–${largest}`} s de pausa` : ''
  return [label, warm > 0 ? `${warm} ${warm === 1 ? 'série de aquecimento' : 'séries de aquecimento'}` : '', pause].filter(Boolean).join(' · ')
}

function Review({ result, S, titleId, start, nav, routine }) {
  if (result.status === 'invalid-time') return <p className="card" role="alert">Escolha entre {ADAPT_MINUTES.min} e {ADAPT_MINUTES.max} minutos inteiros.</p>
  if (result.status === 'protected-routine') return <section className="card" aria-label="Prévia indisponível">
    <p>Esta rotina segue uma prescrição ou contém uma estrutura que precisa ser mantida. Abra a rotina original para seguir o plano.</p>
    <Button type="button" icon="calendar" onClick={() => nav('/plan/r/' + encodeURIComponent(routine.id))}>Ver rotina original</Button>
  </section>

  return <section className="card" aria-labelledby={titleId}>
    <h2 id={titleId}>Prévia da sessão</h2>
    {result.rows.length ? <>
      <p><strong>{Math.ceil(result.seconds / 60)} min estimados</strong> de {result.minutes} min disponíveis</p>
      <p className="small muted">Confira exercícios, cargas e pausas antes de começar. A sessão avulsa registra o treino e preserva a próxima progressão da rotina.</p>
      <ol className="list preview-list" style={{ marginBlock: 12 }}>
        {result.rows.map(item => <li key={item.index} className="lrow">
          <div className="lrow-m">
            <div className="lrow-t">{exerciseName(item.cfg.id)}</div>
            <div className="lrow-s">{lineOf(S, item)}</div>
            {item.swap && <div className="lrow-s">
              {item.swap === 'backup' ? 'Alternativa cadastrada para' : 'Variação revisada para'} {exerciseName(item.from)}
            </div>}
            {item.cfg.sets < item.initialSets && <div className="lrow-s">Séries reduzidas de {item.initialSets} para {item.cfg.sets}</div>}
            {item.initialMinutes !== null && item.cfg.min < item.initialMinutes && <div className="lrow-s">
              Tempo por bloco reduzido de {item.initialMinutes} para {item.cfg.min} min
            </div>}
          </div>
        </li>)}
      </ol>
    </> : <p>Nenhum exercício coube na combinação de tempo e equipamentos. Ajuste suas escolhas e gere outra prévia.</p>}
    {result.omitted.length > 0 && <div style={{ marginBlock: 16 }}>
      <strong>Ficaram de fora</strong>
      <ul className="small muted">
        {result.omitted.map(item => <li key={item.index}>{exerciseName(item.id)}. {omission[item.reason]}</li>)}
      </ul>
    </div>}
    {result.rows.length > 0 && (S.active
      ? <Button type="button" variant="primary" icon="play" onClick={() => nav('/workout')}>Voltar ao treino em andamento</Button>
      : <Button type="button" variant="primary" icon="play" onClick={start}>Iniciar sessão adaptada</Button>)}
  </section>
}

export default function AdaptWorkout() {
  const nav = useNavigate()
  const [query] = useSearchParams()
  const S = useStore(store => store.S)
  const id = useId()
  const iso = todayISO()
  const routines = (S.routines || []).filter(routine => routine.ex?.length)
  const profiles = S.equipProfiles || []
  const [selectedRoutine, setRoutine] = useState(() => query.get('routineId') || preferredRoutine(S, iso) || '')
  const [minutes, setMinutes] = useState('25')
  const [equipmentMode, setEquipment] = useState(null)
  const [custom, setCustom] = useState([])
  const [review, setReview] = useState(null)
  const [notice, setNotice] = useState('')
  const previewRef = useRef(null)

  useEffect(() => { if (review) previewRef.current?.focus() }, [review])

  const activeEquipment = activeProfile(S)?.id
  const mode = equipmentMode ?? (activeEquipment ? `profile:${activeEquipment}` : 'routine')
  const routine = routines.find(item => item.id === selectedRoutine) || routines[0]
  const change = (set, value) => { set(value); setReview(null); setNotice('') }
  const preview = (state, source) => adaptWorkout(state, source, { minutes: Number(minutes), profile: selectProfile(state, mode, custom), iso: todayISO() })
  const generate = event => {
    event.preventDefault()
    setNotice('')
    setReview(preview(S, routine))
  }
  const start = () => {
    const latest = useStore.getState().S
    if (latest.active) { nav('/workout'); return }
    const source = latest.routines?.find(item => item.id === routine.id)
    const current = preview(latest, source)
    if (JSON.stringify(current) !== JSON.stringify(review)) {
      setReview(current)
      setNotice('Sua rotina ou suas configurações mudaram. Revise a prévia atualizada antes de começar.')
      return
    }
    if (current.status === 'ready') startBuiltSession(current.rows.map(row => row.cfg), `${source.name} · sessão adaptada`, undefined, { fixed: true })
  }

  return <div className="narrow">
    <header className="hdr">
      <button type="button" className="iconbtn" data-back="/central" aria-label="Voltar para minha semana" onClick={() => nav('/central')}>
        <Icon name="chevronLeft" />
      </button>
      <h1>Treino que cabe no dia</h1>
    </header>
    {!routine ? <section className="card">
      <p>Crie uma rotina com exercícios para preparar sua primeira sessão adaptada.</p>
      <Button type="button" variant="primary" icon="calendar" onClick={() => nav('/plan')}>Abrir meu plano</Button>
    </section> : <>
      <form className="card" onSubmit={generate} style={{ display: 'grid', gap: 10 }}>
        <label htmlFor={`${id}-routine`}>Rotina</label>
        <select className="field" id={`${id}-routine`} value={routine.id} onChange={event => change(setRoutine, event.target.value)}>
          {routines.map(item => <option value={item.id} key={item.id}>{item.name}</option>)}
        </select>
        <label htmlFor={`${id}-time`}>Tempo disponível em minutos</label>
        <input className="field" id={`${id}-time`} type="number" inputMode="numeric" min={ADAPT_MINUTES.min} max={ADAPT_MINUTES.max}
          value={minutes} onChange={event => change(setMinutes, event.target.value)} required />
        <label htmlFor={`${id}-equipment`}>Equipamentos disponíveis</label>
        <select className="field" id={`${id}-equipment`} value={mode} onChange={event => change(setEquipment, event.target.value)}>
          <option value="routine">Usar os equipamentos da rotina</option>
          <option value="bodyweight">Apenas peso corporal</option>
          <option value="custom">Escolher equipamentos para hoje</option>
          {profiles.map(profile => <option value={`profile:${profile.id}`} key={profile.id}>{profile.name}</option>)}
        </select>
        {mode === 'custom' && <fieldset style={{ border: 0, margin: 0, padding: 0 }}>
          <legend className="small muted">Marque o que você tem hoje</legend>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(140px, 1fr))', gap: '0 10px' }}>
            {ALL_EQUIPMENT.filter(eq => eq !== 'body weight').map(eq => <label className="row" key={eq} style={{ minHeight: 44, gap: 8, fontSize: 'var(--fs-subhead)' }}>
              <input type="checkbox" checked={custom.includes(eq)} style={{ width: 18, height: 18, flex: '0 0 auto', accentColor: 'var(--acc)' }}
                onChange={event => change(setCustom, toggleEquipment(custom, eq, event.target.checked))} />
              {t(eq)}
            </label>)}
          </div>
        </fieldset>}
        <Button type="submit" icon="clock" variant={review ? 'tinted' : 'primary'}>Gerar prévia</Button>
      </form>
      {notice && <p className="card" role="status">{notice}</p>}
      {review && <div ref={previewRef} tabIndex={-1}>
        <Review result={review} S={S} titleId={`${id}-preview`} routine={routine} start={start} nav={nav} />
      </div>}
    </>}
  </div>
}
