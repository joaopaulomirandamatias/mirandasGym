import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { buddyProgressMilestones, buddyProgressReport, progressAnalysisLink } from '../lib/buddy-progress-report.js'
import { recordBuddySummaryActivity } from '../lib/buddy-summary-activity.js'
import { exerciseHistory } from '../lib/exercise-history.js'
import { allExercises } from '../lib/exercises.js'
import { exView } from '../lib/ex-unit.js'
import { isGymSplit, onlyPlace, placesOf } from '../lib/gym-split.js'
import { metricEntriesForExercise } from '../lib/history.js'
import { dateLocale, t } from '../lib/i18n.js'
import { currentAppAccess } from '../lib/plan-exercise-access.js'
import { planHistoryState, planHistoryWindow } from '../lib/plan-history-access.js'
import { useStore } from '../store/useStore.js'
import {
  exerciseNameText, fmtDate, fmtDateRange, fmtDur, fmtNum, isoOf, localTZ, weekDayOffset, weekKey, weekOrder, weekStartOf,
} from '../lib/format.js'
import LineChart from './LineChart.jsx'
import { Button, Segmented } from './ui.jsx'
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

function ActivityCalendar({ report, weekStart, pt, visibleFrom }) {
  const weekdays = new Intl.DateTimeFormat(dateLocale(), { weekday: 'short', timeZone: 'UTC' })
  const [selectedIso, setSelectedIso] = useState('')
  const selected = (!visibleFrom || selectedIso >= visibleFrom) && report.days.find(day => day.iso === selectedIso)
  const firstColumn = weekDayOffset(new Date(report.range.from + 'T12:00:00').getDay(), weekStart) + 1
  return <>
    <div className="buddy-progress-calendar" role="group" aria-label={pt ? 'Calendário de treinos' : 'Workout calendar'}>
      {weekOrder(weekStart).map(day => <span key={day} aria-hidden="true">{weekdays.format(Date.UTC(2026, 0, 4 + day))}</span>)}
      {report.days.map((day, index) => {
        const position = index === 0 ? { gridColumnStart: firstColumn } : undefined
        return visibleFrom && day.iso < visibleFrom
          ? <span key={day.iso} style={position} aria-hidden="true" />
          : <button key={day.iso} type="button" className={'buddy-progress-day' + (day.sessions > 0 ? ' is-active' : '')}
            style={position} aria-pressed={selectedIso === day.iso}
            aria-label={`${fmtDate(day.iso, true)} · ${activityDescription(day, pt)}`}
            onClick={() => setSelectedIso(day.iso)}>{fmtNum(Number(day.iso.slice(-2)))}</button>
      })}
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

const WEEK_MILESTONE = 4
const TIME_MILESTONE_HOURS = 10
const REPORT_VIEW_RATIO = 0.5
const REPORT_VIEW_MS = 750

function reportActivityAccount(state) {
  return state.ready && !state.sync?.held && !state.sync?.auth && !state.tourSandbox &&
    state.config?.buddySummaryActivity === true ? state.user?.id : null
}

function useReportActivity(period, periodStart) {
  const accountId = useStore(reportActivityAccount)
  const totals = useRef(null)
  const attempted = useRef(new Set())
  useEffect(() => {
    const target = totals.current
    if (!accountId || !periodStart || !target || typeof IntersectionObserver !== 'function') return
    const key = JSON.stringify([accountId, period, periodStart])
    if (attempted.current.has(key)) return
    let observer = null
    let timer = null
    const cancelExposure = () => {
      clearTimeout(timer)
      timer = null
    }
    const stop = () => {
      cancelExposure()
      observer?.disconnect()
      observer = null
    }
    const observeForeground = () => {
      if (document.visibilityState !== 'visible') { stop(); return }
      if (observer || attempted.current.has(key)) return
      const watching = new IntersectionObserver(entries => {
        if (observer !== watching) return
        const substantiallyVisible = entry => entry.isIntersecting && entry.intersectionRatio >= REPORT_VIEW_RATIO
        if (entries.some(entry => entry.target === target && !substantiallyVisible(entry))) cancelExposure()
        const entry = entries.at(-1)
        if (entry?.target !== target || !substantiallyVisible(entry)) return
        if (timer != null) return
        timer = setTimeout(() => {
          timer = null
          if (totals.current !== target || !target.isConnected || document.visibilityState !== 'visible' ||
              reportActivityAccount(useStore.getState()) !== accountId) return
          attempted.current.add(key)
          stop()
          const event = period === 'week' ? 'weekly-report' : 'monthly-report'
          void recordBuddySummaryActivity(event, accountId).catch(() => {})
        }, REPORT_VIEW_MS)
      }, { threshold: REPORT_VIEW_RATIO })
      observer = watching
      observer.observe(target)
    }
    observeForeground()
    document.addEventListener('visibilitychange', observeForeground)
    return () => {
      document.removeEventListener('visibilitychange', observeForeground)
      stop()
    }
  }, [accountId, period, periodStart])
  return totals
}

function Milestone({ title, detail, value, goal, pt }) {
  const reached = value >= goal
  const reachedText = pt ? 'Marco atingido' : 'Milestone reached'

  return <div className="buddy-progress-milestone">
    <h4>{title}</h4>
    <p className="small muted">{detail}</p>
    <progress max={goal} value={Math.min(value, goal)} aria-label={title}
      aria-valuetext={reached ? `${detail}. ${reachedText}` : detail} />
    {reached && <p className="small buddy-progress-milestone-reached">{reachedText}</p>}
  </div>
}

function PersonalMilestones({ milestones, historyDays, pt }) {
  const heading = useId()
  const { activeWeeks, durationMs, timedSessions } = milestones
  const time = timedSessions === 0 ? (pt ? 'Sem tempo registrado' : 'No recorded time')
    : durationMs < 60000 ? (pt ? 'Menos de 1 min' : 'Under 1 min') : fmtDur(durationMs)
  const scope = historyDays ? (pt ? `Últimos ${fmtNum(historyDays)} dias` : `Last ${fmtNum(historyDays)} days`)
    : (pt ? 'Todo o histórico registrado' : 'All recorded history')
  const weeks = fmtNum(activeWeeks)
  const weekGoal = fmtNum(WEEK_MILESTONE)
  const timeGoal = `${fmtNum(TIME_MILESTONE_HOURS)} h`

  return <section className="buddy-progress-milestones" aria-labelledby={heading}>
    <h3 id={heading}>{pt ? 'Marcos pessoais' : 'Personal milestones'}</h3>
    <p className="small muted">{scope}</p>
    <div className="buddy-progress-milestones-grid">
      <Milestone title={pt ? 'Semanas com treino' : 'Weeks with workouts'}
        detail={pt ? `${weeks} ${activeWeeks === 1 ? 'semana' : 'semanas'} · Meta de ${weekGoal}`
          : `${weeks} ${activeWeeks === 1 ? 'week' : 'weeks'} · ${weekGoal}-week goal`}
        value={activeWeeks} goal={WEEK_MILESTONE} pt={pt} />
      <Milestone title={pt ? 'Tempo de treino' : 'Workout time'}
        detail={pt ? `${time} · Meta de ${timeGoal}` : `${time} · ${timeGoal} goal`}
        value={timedSessions > 0 ? durationMs : 0} goal={TIME_MILESTONE_HOURS * 60 * 60 * 1000} pt={pt} />
    </div>
  </section>
}

export default function BuddyProgressReport({ S, today, pt, noticePeriod, noticeStart }) {
  const heading = useId()
  const nav = useNavigate()
  const [params] = useSearchParams()
  const fromAnalysis = params.get('analysis') === '1'
  const analysisEnabled = useStore(state => Boolean(state.user && state.config?.buddyProgressAnalysis === true))
  const syncUser = useStore(state => state.ready && !state.sync?.held ? state.user?.id : null)
  const pullState = useStore(state => state.pullState)
  const appAccess = useStore(currentAppAccess)
  const monthlyAllowed = appAccess?.tier !== 'free'
  const historyWindow = useMemo(() => planHistoryWindow(appAccess, today), [appAccess, today])
  const visibleState = useMemo(() => planHistoryState(S, historyWindow), [S, historyWindow])
  const milestones = useMemo(() => buddyProgressMilestones(visibleState, today), [visibleState, today])
  const initialNotice = useMemo(() => {
    if ((noticePeriod !== 'week' && noticePeriod !== 'month') || !noticeStart) return null
    if (noticePeriod === 'month' && !monthlyAllowed) return null
    // The link preserves the week it was built for, even if the profile's week start changed.
    const profile = noticePeriod === 'week'
      ? { ...visibleState, weekStart: new Date(noticeStart + 'T12:00:00').getDay() } : visibleState
    const report = buddyProgressReport(profile, { period: noticePeriod, today, anchor: noticeStart })
    return report?.range.from === noticeStart && (fromAnalysis || report.range.status === 'closed') ? report : null
  }, [visibleState, today, noticePeriod, noticeStart, fromAnalysis, monthlyAllowed])
  const [chosenPeriod, setPeriod] = useState(() => initialNotice?.period || 'week')
  const [selection, setSelection] = useState(() => initialNotice ? 'notice' : 'current')
  const period = monthlyAllowed ? chosenPeriod : 'week'
  const weekStart = weekStartOf(S)
  const firstDay = period === 'week' ? weekKey(today, weekStart) : today.slice(0, 7) + '-01'
  const fromNotice = period === initialNotice?.period && selection === 'notice'
  const noticeToRefresh = fromNotice && !fromAnalysis ? initialNotice.range.from : null
  useEffect(() => {
    // Following a link back to an open app may not trigger a foreground or online check.
    if (syncUser && noticeToRefresh) void pullState()
  }, [syncUser, noticeToRefresh, period, pullState])
  const anchor = selection === 'previous' ? precedingDay(firstDay) : today
  const report = useMemo(() => fromNotice ? initialNotice : buddyProgressReport(visibleState, { period, today, anchor }),
    [fromNotice, initialNotice, visibleState, period, today, anchor])
  const range = report?.range
  const visibleFrom = historyWindow?.from
  const periodOutsideHistory = Boolean(range && visibleFrom && range.through < visibleFrom)
  const reportTotalsRef = useReportActivity(period, periodOutsideHistory ? null : range?.from)
  const periodWorkouts = useMemo(() => !range || period !== 'month' ? [] : (visibleState.workouts || [])
    .filter(workout => workout?.d >= range.from && workout.d <= range.through),
  [visibleState.workouts, range, period])
  if (!report) return null
  const { totals, comparison } = report
  const canCompare = !visibleFrom || comparison.previous.from >= visibleFrom
  const matchesWeekStart = period !== 'week' || weekKey(range.from, weekStart) === range.from
  const canAnalyze = analysisEnabled && appAccess?.tier !== 'free' && matchesWeekStart && totals.sessions > 0
  const calendarWeekStart = fromNotice && period === 'week' ? new Date(range.from + 'T12:00:00').getDay() : weekStart
  return <section className="card buddy-progress" aria-labelledby={heading}>
    <h2 id={heading}>{pt ? 'Meu progresso' : 'My progress'}</h2>
    {monthlyAllowed ? <Segmented value={period} onChange={value => { setPeriod(value); setSelection('current') }} options={[
      { value: 'week', label: pt ? 'Semana' : 'Week' },
      { value: 'month', label: pt ? 'Mês' : 'Month' },
    ]} /> : <p className="small muted">{pt ? 'O Grátis inclui o resumo semanal. O Essencial libera o resumo mensal.'
      : 'The Free plan includes the weekly summary. Essential unlocks the monthly summary.'}</p>}
    <Segmented value={fromNotice ? 'notice' : selection === 'previous' ? 'previous' : 'current'} onChange={setSelection} options={[
      { value: 'current', label: pt ? 'Atual' : 'Current' },
      { value: 'previous', label: pt ? 'Anterior' : 'Previous' },
      ...(period === initialNotice?.period ? [{ value: 'notice', label: fromAnalysis
        ? (pt ? 'Da análise' : 'From analysis') : (pt ? 'Do aviso' : 'From notification') }] : []),
    ]} />
    <p className="small muted buddy-progress-period">
      {fmtDateRange(range.from, range.through)}
      {range.status === 'current' && (pt ? ' · Em andamento' : ' · In progress')}
    </p>
    {visibleFrom && range.from < visibleFrom && <p className="small muted">
      {pt ? `Seu plano mostra os últimos ${fmtNum(appAccess.historyDays)} dias de histórico (desde ${fmtDate(visibleFrom)}).`
        : `Your plan shows the last ${fmtNum(appAccess.historyDays)} days of history (starting ${fmtDate(visibleFrom)}).`}
    </p>}
    <dl ref={reportTotalsRef} key={`${period}:${range.from}`} className="buddy-progress-totals">
      <div><dt>{pt ? 'Dias ativos' : 'Active days'}</dt><dd>{periodOutsideHistory ? '–' : fmtNum(totals.activeDays)}</dd></div>
      <div><dt>{pt ? 'Sessões' : 'Sessions'}</dt><dd>{periodOutsideHistory ? '–' : fmtNum(totals.sessions)}</dd></div>
      <div><dt>{pt ? 'Tempo registrado' : 'Recorded time'}</dt>
        <dd>{totals.timedSessions > 0 ? fmtDur(totals.durationMs) : '–'}</dd></div>
    </dl>
    {canCompare && comparison.previous.sessions > 0 && <p className="small muted">
      {pt ? `${sessionCount(comparison.current.sessions, pt)} ante ${sessionCount(comparison.previous.sessions, pt)} no intervalo equivalente anterior.`
        : `${sessionCount(comparison.current.sessions, pt)} vs ${sessionCount(comparison.previous.sessions, pt)} in the equivalent previous period.`}
    </p>}
    {canAnalyze && <Button type="button" icon="sparkles" className="buddy-progress-action"
      onClick={() => nav(progressAnalysisLink(period, range.from, localTZ()))}>
      {pt ? 'Entender meu progresso' : 'Understand my progress'}
    </Button>}
    {!periodOutsideHistory && <ActivityCalendar key={range.from} report={report} weekStart={calendarWeekStart} pt={pt} visibleFrom={visibleFrom} />}
    {period === 'month' && <ExerciseProgress S={visibleState} workouts={periodWorkouts} pt={pt} />}
    <PersonalMilestones milestones={milestones} historyDays={historyWindow ? appAccess.historyDays : null} pt={pt} />
  </section>
}
