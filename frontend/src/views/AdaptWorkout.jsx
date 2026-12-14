import { useEffect, useId, useMemo, useRef, useState } from 'react'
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
import { currentAppAccess } from '../lib/plan-exercise-access.js'

const BODYWEIGHT = { accV: ACC_V, equipment: [] }
const exerciseName = id => id ? exerciseNameFor(exOr(id)) : 'Exercício desconhecido'
const omission = {
  equipment: 'Equipamento indisponível e sem uma alternativa compatível.',
  missing: 'Exercício indisponível no catálogo desta conta.',
  time: 'Ficou de fora para caber no tempo.'
}
const changed = 'Sua rotina ou suas configurações mudaram. Revise a prévia atualizada antes de começar.'

function canAdapt(store) {
  return store.ready !== false && !store.sync?.held && !store.sync?.auth &&
    store.sync?.status !== 'held' && store.sync?.status !== 'auth'
}

function scopeOf(store) {
  return JSON.stringify([store.user?.id ?? null, store.sync?.server ?? null, !!store.tourSandbox, canAdapt(store)])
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

function equipmentModeOf(S, selected) {
  const active = activeProfile(S)?.id
  return selected ?? (active ? `profile:${active}` : 'routine')
}

function buildReview(S, access, request, iso = todayISO()) {
  const routine = S.routines?.find(item => item.id === request.routineId)
  const mode = equipmentModeOf(S, request.equipmentMode)
  const profile = selectProfile(S, mode, request.custom)
  const result = adaptWorkout(S, routine, { minutes: request.minutes, profile, iso, appAccess: access, choices: request.choices })
  return { request, routine, result, signature: JSON.stringify([iso, mode, routine?.name, S.unit, S.exUnit, speedUnitOf(S), result]) }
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

function ExerciseChoice({ id, item, selected, onChoose }) {
  if ((item.alternatives?.length ?? 0) < 2) return null
  return <div style={{ marginBlockStart: 12 }}>
    <label className="lrow-s" htmlFor={id}>Opções para {exerciseName(item.from ?? item.id)}</label>
    <select className="field" id={id} value={selected} style={{ display: 'block', width: '100%', minWidth: 0 }}
      onChange={event => onChoose(item.index, event.target.value)}>
      {item.alternatives.map(option => <option key={option.id} value={option.id}>
        {exerciseName(option.id)}{option.swap === 'backup' ? ' · alternativa cadastrada'
          : option.swap ? ' · variação revisada' : ' · original'}
      </option>)}
    </select>
  </div>
}

function Review({ result, S, titleId, start, nav, routine, onChoose, needsReview }) {
  if (result.status === 'invalid-time') return <p className="card" role="alert">Escolha entre {ADAPT_MINUTES.min} e {ADAPT_MINUTES.max} minutos inteiros.</p>
  if (result.status === 'protected-routine') return <section className="card" aria-label="Prévia indisponível">
    <p>Esta rotina segue uma prescrição ou contém uma estrutura que precisa ser mantida. Abra a rotina original para seguir o plano.</p>
    <Button type="button" icon="calendar" onClick={() => nav('/plan/r/' + encodeURIComponent(routine.id))}>Ver rotina original</Button>
  </section>

  const items = [...result.rows, ...result.omitted].sort((a, b) => a.index - b.index)
  return <section className="card" aria-labelledby={titleId}>
    <h2 id={titleId}>Prévia da sessão</h2>
    {result.rows.length ? <>
      <p><strong>{Math.ceil(result.seconds / 60)} min estimados</strong> de {result.minutes} min disponíveis</p>
      <p className="small muted">Confira exercícios, cargas e pausas antes de começar. A sessão avulsa registra o treino e preserva a próxima progressão da rotina.</p>
    </> : <p>Nenhum exercício coube na combinação de tempo e equipamentos. Você pode testar outra opção ou ajustar o tempo.</p>}
    {result.omitted.length > 0 && <p className="small muted">
      {result.omitted.length === 1 ? '1 exercício ficou de fora da sessão.' : `${result.omitted.length} exercícios ficaram de fora da sessão.`}
    </p>}
    {items.length > 0 && <ol className="list preview-list" style={{ marginBlock: 12 }}>
      {items.map(item => <li key={item.index} className="lrow">
        <div className="lrow-m" style={{ minWidth: 0 }}>
          <div className="lrow-t">{exerciseName(item.cfg?.id ?? item.selectedId ?? item.id)}</div>
          {item.reason ? <div className="lrow-s">{omission[item.reason]}</div> : <>
            <div className="lrow-s">{lineOf(S, item)}</div>
            {item.swap && <div className="lrow-s">
              {item.swap === 'backup' ? 'Alternativa cadastrada para' : 'Variação revisada para'} {exerciseName(item.from)}
            </div>}
            {item.cfg.sets < item.initialSets && <div className="lrow-s">Séries reduzidas de {item.initialSets} para {item.cfg.sets}</div>}
            {item.initialMinutes !== null && item.cfg.min < item.initialMinutes && <div className="lrow-s">
              Tempo por bloco reduzido de {item.initialMinutes} para {item.cfg.min} min
            </div>}
          </>}
          <ExerciseChoice id={`${titleId}-choice-${item.index}`} item={item} selected={item.cfg?.id ?? item.selectedId} onChoose={onChoose} />
        </div>
      </li>)}
    </ol>}
    {result.rows.length > 0 && (S.active
      ? <Button type="button" variant="primary" icon="play" onClick={() => nav('/workout')}>Voltar ao treino em andamento</Button>
      : <Button type="button" variant="primary" icon={needsReview ? 'check' : 'play'} onClick={start}>
        {needsReview ? 'Confirmar prévia atualizada' : 'Iniciar sessão adaptada'}
      </Button>)}
  </section>
}

function AdaptWorkoutView({ scope }) {
  const nav = useNavigate()
  const [query] = useSearchParams()
  const S = useStore(store => store.S)
  const access = useStore(currentAppAccess)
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
  const focusPreview = useRef(false)
  const reviewRef = useRef(null)
  const mounted = useRef(false)

  useEffect(() => {
    mounted.current = true
    const unsubscribe = useStore.subscribe(store => {
      if (scopeOf(store) !== scope && reviewRef.current) {
        reviewRef.current = null
        setReview(null)
        setNotice('')
      }
    })
    return () => { mounted.current = false; unsubscribe() }
  }, [scope])
  useEffect(() => {
    if (!review || !focusPreview.current) return
    focusPreview.current = false
    previewRef.current?.focus()
  }, [review])

  const mode = equipmentModeOf(S, equipmentMode)
  const routine = routines.find(item => item.id === selectedRoutine) || routines[0]
  const currentReview = useMemo(() => review && buildReview(S, access, review.request, iso), [S, access, review, iso])
  const needsReview = currentReview && currentReview.signature !== review.signature
  function replaceReview(next) {
    reviewRef.current = next
    setReview(next)
  }
  const change = (set, value) => { set(value); replaceReview(null); setNotice('') }
  function localStore() {
    const store = useStore.getState()
    return mounted.current && scopeOf(store) === scope ? store : null
  }
  const generate = event => {
    event.preventDefault()
    const store = localStore()
    if (!store || !routine) return
    setNotice('')
    focusPreview.current = true
    replaceReview(buildReview(store.S, currentAppAccess(store), {
      routineId: routine.id, minutes: Number(minutes), equipmentMode, custom, choices: {},
    }))
  }
  function verify(expected) {
    const store = localStore()
    if (!store || !expected || reviewRef.current !== expected || store.S.active) return null
    const latest = buildReview(store.S, currentAppAccess(store), expected.request)
    if (latest.signature !== expected.signature) {
      replaceReview(latest)
      setNotice(changed)
      return null
    }
    return { latest, store }
  }
  function choose(index, nextId) {
    const verified = verify(review)
    if (!verified) return
    const { latest, store } = verified
    const item = latest.result.rows.find(row => row.index === index) ?? latest.result.omitted.find(row => row.index === index)
    if (!item?.alternatives?.some(option => option.id === nextId)) return
    const request = { ...review.request, choices: { ...review.request.choices, [index]: nextId } }
    const next = buildReview(store.S, currentAppAccess(store), request)
    replaceReview(next)
    const before = latest.result.omitted.map(row => row.index)
    const newlyOmitted = next.result.omitted.filter(row => !before.includes(row.index)).length
    setNotice(newlyOmitted ? 'Prévia recalculada. Confira os exercícios que ficaram de fora.' : 'Prévia recalculada.')
  }
  const start = () => {
    if (localStore()?.S.active) { nav('/workout'); return }
    const computed = verify(review)?.latest
    if (computed?.result.status !== 'ready') return
    startBuiltSession(computed.result.rows.map(row => row.cfg), `${computed.routine.name} · sessão adaptada`, undefined, {
      fixed: true,
      validate: () => verify(review)?.latest.result.status === 'ready',
    })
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
      {(needsReview || notice) && <p className="card" role="status">{needsReview ? changed : notice}</p>}
      {currentReview && <div ref={previewRef} tabIndex={-1}>
        <Review result={currentReview.result} S={S} titleId={`${id}-preview`} routine={currentReview.routine}
          start={start} nav={nav} onChoose={choose} needsReview={needsReview} />
      </div>}
    </>}
  </div>
}

export default function AdaptWorkout() {
  const scope = useStore(scopeOf)
  const available = useStore(canAdapt)
  const nav = useNavigate()
  if (!available) return <div className="narrow">
    <header className="hdr"><h1>Treino que cabe no dia</h1></header>
    <section className="card">
      <p>Confira o acesso a este perfil antes de adaptar o treino.</p>
      <Button type="button" onClick={() => nav('/settings/account')}>Abrir minha conta</Button>
    </section>
  </div>
  return <AdaptWorkoutView key={scope} scope={scope} />
}
