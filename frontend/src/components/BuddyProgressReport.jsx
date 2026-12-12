import { useId, useMemo, useState } from 'react'
import { buddyProgressReport } from '../lib/buddy-progress-report.js'
import { exerciseHistory } from '../lib/exercise-history.js'
import { allExercises } from '../lib/exercises.js'
import { exView } from '../lib/ex-unit.js'
import { isGymSplit, onlyPlace, placesOf } from '../lib/gym-split.js'
import { metricEntriesForExercise } from '../lib/history.js'
import { dateLocale, t } from '../lib/i18n.js'
import {
  exerciseNameText, fmtDate, fmtDateRange, fmtDur, fmtNum, isoOf, weekDayOffset, weekKey, weekOrder, weekStartOf,
} from '../lib/format.js'
import LineChart from './LineChart.jsx'
import { Segmented } from './ui.jsx'
import './BuddyProgressReport.css'

function precedingDay(iso) {
  const date = new Date(iso + 'T12:00:00')
  date.setDate(date.getDate() - 1)
  return isoOf(date)
}

function sessionCount(count, pt) {
  if (pt) return count === 1 ? '1 sessão' : `${fmtNum(count)} sessões`
  return count === 1 ? '1 session' : `${fmtNum(count)} sessions`
}

function activityDescription(day, pt) {
  return [sessionCount(day.sessions, pt), day.timedSessions > 0 && fmtDur(day.durationMs)].filter(Boolean).join(' · ')
}

function ActivityCalendar({ report, weekStart, pt }) {
  const weekdays = new Intl.DateTimeFormat(dateLocale(), { weekday: 'short', timeZone: 'UTC' })
  const [selectedIso, setSelectedIso] = useState('')
  const selected = report.days.find(day => day.iso === selectedIso)
  const firstColumn = weekDayOffset(new Date(report.range.from + 'T12:00:00').getDay(), weekStart) + 1
  return <>
    <div className="buddy-progress-calendar" role="group" aria-label={pt ? 'Calendário de treinos' : 'Workout calendar'}>
      {weekOrder(weekStart).map(day => <span key={day} aria-hidden="true">{weekdays.format(Date.UTC(2026, 0, 4 + day))}</span>)}
      {report.days.map((day, index) => <button key={day.iso} type="button"
        className={'buddy-progress-day' + (day.sessions > 0 ? ' is-active' : '')}
        style={index === 0 ? { gridColumnStart: firstColumn } : undefined}
        aria-pressed={selectedIso === day.iso}
        aria-label={`${fmtDate(day.iso, true)} · ${activityDescription(day, pt)}`}
        onClick={() => setSelectedIso(day.iso)}>{fmtNum(Number(day.iso.slice(-2)))}</button>)}
    </div>
    {selected && <p className="small buddy-progress-day-detail" aria-live="polite">
      {fmtDate(selected.iso, true)} · {activityDescription(selected, pt)}
    </p>}
  </>
}

function ExerciseProgress({ S, workouts, pt }) {
  const [chosenId, setChosenId] = useState('')
  const [chosenPlace, setChosenPlace] = useState('')
  const exercises = useMemo(() => {
    const ids = new Set()
    for (const workout of workouts) {
      for (const entry of Array.isArray(workout.entries) ? workout.entries : []) {
        if (entry?.id && !ids.has(entry.id) && metricEntriesForExercise(workout, entry.id).length) ids.add(entry.id)
      }
    }
    return allExercises(S).filter(exercise => ids.has(exercise.id))
      .map(exercise => ({ id: exercise.id, name: exerciseNameText(exercise) }))
      .sort((a, b) => a.name.localeCompare(b.name, dateLocale()))
  }, [S, workouts, pt])
  const exercise = exercises.find(item => item.id === chosenId) || exercises[0]
  const { history, places, scoped, place } = useMemo(() => {
    if (!exercise) return {}
    const full = exView({ ...S, workouts }, exercise.id)
    const places = isGymSplit(full, exercise.id) ? placesOf(full, exercise.id) : []
    const place = places.find(item => item.key === chosenPlace) || places[0]
    const scoped = place ? onlyPlace(full, exercise.id, place.key) : full
    return { history: exerciseHistory(scoped, exercise.id), places, scoped, place }
  }, [S, workouts, exercise, chosenPlace])
  if (!exercise || !history) return null
  const unit = history.metric === 'weight' ? scoped.unit
    : { reps: t('reps'), sec: 's', m: 'm', min: t('min') }[history.metric]
  return <div className="buddy-progress-exercise">
    <label>{pt ? 'Evolução por exercício' : 'Progress by exercise'}
      <select value={exercise.id} onChange={event => { setChosenId(event.target.value); setChosenPlace('') }}>
        {exercises.map(item => <option value={item.id} key={item.id}>{item.name}</option>)}
      </select>
    </label>
    {places.length > 1 && <label>{pt ? 'Academia ou equipamento' : 'Gym or equipment'}
      <select value={place.key} onChange={event => setChosenPlace(event.target.value)}>
        {places.map(item => <option value={item.key} key={item.key}>{item.label || t('My gym')}</option>)}
      </select>
    </label>}
    {history.points.length > 1
      ? <LineChart points={history.points} h={140} unit={unit} ariaLabel={exercise.name} />
      : <p className="small muted">{pt ? 'A curva aparece com duas sessões comparáveis.' : 'Two comparable sessions are needed for a chart.'}</p>}
  </div>
}

export default function BuddyProgressReport({ S, today, pt, noticePeriod, noticeStart }) {
  const heading = useId()
  const initialNotice = useMemo(() => {
    if ((noticePeriod !== 'week' && noticePeriod !== 'month') || !noticeStart) return null
    const report = buddyProgressReport(S, { period: noticePeriod, today, anchor: noticeStart })
    return report?.range.from === noticeStart && report.range.status === 'closed' ? report : null
  }, [S, today, noticePeriod, noticeStart])
  const [period, setPeriod] = useState(() => initialNotice?.period || 'week')
  const [selection, setSelection] = useState(() => initialNotice ? 'notice' : 'current')
  const weekStart = weekStartOf(S)
  const firstDay = period === 'week' ? weekKey(today, weekStart) : today.slice(0, 7) + '-01'
  const fromNotice = period === initialNotice?.period && selection === 'notice'
  const anchor = fromNotice ? noticeStart : selection === 'previous' ? precedingDay(firstDay) : today
  const report = useMemo(() => buddyProgressReport(S, { period, today, anchor }), [S, period, today, anchor])
  const range = report?.range
  const periodWorkouts = useMemo(() => !range || period !== 'month' ? [] : (S.workouts || [])
    .filter(workout => workout?.d >= range.from && workout.d <= range.through),
  [S.workouts, range, period])
  if (!report) return null
  const { totals, comparison } = report
  return <section className="card buddy-progress" aria-labelledby={heading}>
    <h2 id={heading}>{pt ? 'Meu progresso' : 'My progress'}</h2>
    <Segmented value={period} onChange={value => { setPeriod(value); setSelection('current') }} options={[
      { value: 'week', label: pt ? 'Semana' : 'Week' },
      { value: 'month', label: pt ? 'Mês' : 'Month' },
    ]} />
    <Segmented value={fromNotice ? 'notice' : selection === 'previous' ? 'previous' : 'current'} onChange={setSelection} options={[
      { value: 'current', label: pt ? 'Atual' : 'Current' },
      { value: 'previous', label: pt ? 'Anterior' : 'Previous' },
      ...(period === initialNotice?.period ? [{ value: 'notice', label: pt ? 'Do aviso' : 'From notification' }] : []),
    ]} />
    <p className="small muted buddy-progress-period">
      {fmtDateRange(range.from, range.through)}
      {range.status === 'current' && (pt ? ' · Em andamento' : ' · In progress')}
    </p>
    <dl className="buddy-progress-totals">
      <div><dt>{pt ? 'Dias ativos' : 'Active days'}</dt><dd>{fmtNum(totals.activeDays)}</dd></div>
      <div><dt>{pt ? 'Sessões' : 'Sessions'}</dt><dd>{fmtNum(totals.sessions)}</dd></div>
      <div><dt>{pt ? 'Tempo registrado' : 'Recorded time'}</dt>
        <dd>{totals.timedSessions > 0 ? fmtDur(totals.durationMs) : '–'}</dd></div>
    </dl>
    {comparison.previous.sessions > 0 && <p className="small muted">
      {pt ? `${sessionCount(comparison.current.sessions, pt)} ante ${sessionCount(comparison.previous.sessions, pt)} no intervalo equivalente anterior.`
        : `${sessionCount(comparison.current.sessions, pt)} vs ${sessionCount(comparison.previous.sessions, pt)} in the equivalent previous period.`}
    </p>}
    <ActivityCalendar key={range.from} report={report} weekStart={weekStart} pt={pt} />
    {period === 'month' && <ExerciseProgress S={S} workouts={periodWorkouts} pt={pt} />}
  </section>
}
