import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { validProgressDay } from '../../../api/coach/core/progress-periods.js'
import { useStore } from '../store/useStore.js'
import { useUI } from '../store/useUI.js'
import { fmtChatTimestamp, fmtDate, fmtDateRange, fmtNum, isoOf, todayISO, weekKey, weekStartOf } from '../lib/format.js'
import { daySessions } from '../lib/day-sessions.js'
import { excusedOn } from '../lib/day-notes.js'
import { reminderOf } from '../lib/checkin-reminder.js'
import { workoutsLeft } from '../lib/week-left.js'
import { getLang, t, useLang } from '../lib/i18n.js'
import { previewSheet, startOrPreview } from '../components/StartSheets.jsx'
import { queueOf } from '../lib/queue.js'
import { currentAppAccess } from '../lib/plan-exercise-access.js'
import { buddyReturnDay, buddyReturnPreference } from '../lib/buddy-return.js'
import { recordBuddySummaryActivity } from '../lib/buddy-summary-activity.js'
import Buddy from '../components/Buddy.jsx'
import BuddyReturn from '../components/BuddyReturn.jsx'
import BuddyProgressEmailSettings from '../components/BuddyProgressEmailSettings.jsx'
import BuddyProgressNotificationSettings from '../components/BuddyProgressNotificationSettings.jsx'
import BuddyProgressPausedSubscription, { buddyProgressContactOwner } from '../components/BuddyProgressPausedSubscription.jsx'
import BuddyProgressWhatsAppSettings from '../components/BuddyProgressWhatsAppSettings.jsx'
import BuddyProgressReport from '../components/BuddyProgressReport.jsx'
import BuddyRoutineReview from '../components/BuddyRoutineReview.jsx'
import CardHead from '../components/CardHead.jsx'
import Icon from '../components/Icon.jsx'
import { Button } from '../components/ui.jsx'

const readyRoutine = routine => !!routine?.ex?.length
const through = (iso, days) => {
  const day = new Date(iso + 'T12:00:00')
  day.setDate(day.getDate() + days)
  return isoOf(day)
}

function firstReadySession(S, iso, today, pending = () => true) {
  return daySessions(S, iso, today).map(ids => ids.map(id => S.routines.find(routine => routine?.id === id))
    .filter(routine => readyRoutine(routine) && pending(routine.id))).find(routines => routines.length > 0)
}

function upcomingSession(S, today) {
  for (let offset = 1; offset <= 7; offset++) {
    const iso = through(today, offset)
    if (excusedOn(S, iso)) continue
    const routines = firstReadySession(S, iso, today)
    if (routines) return { iso, routines }
  }
  return null
}

export function weekOverview(S, today = todayISO()) {
  const state = { ...S, routines: S.routines || [], workouts: (S.workouts || []).filter(Boolean), week: S.week || {}, dayPlan: S.dayPlan || {} }
  const weekStart = weekStartOf(state)
  const week = weekKey(today, weekStart)
  const logged = state.workouts.filter(workout => validProgressDay(workout.d) && workout.d >= week && workout.d <= today)
  const doneToday = new Set(logged.filter(workout => workout.d === today)
    .flatMap(workout => workout.routineIds?.length ? workout.routineIds : [workout.routineId]))
  const queue = queueOf(state)
  const queueIds = new Set(queue?.ids || [])
  const restToday = state.dayPlan[today] === 'rest' || excusedOn(state, today)
  const plannedToday = restToday ? null : firstReadySession(state, today, today, id => !doneToday.has(id) || queueIds.has(id))
  const progress = workoutsLeft(state, today)
  const next = plannedToday ? { iso: today, routines: plannedToday } : upcomingSession(state, today)
  const hasPlan = !!progress || !!queue || Object.entries(state.dayPlan).some(([iso, id]) => iso >= today && id && id !== 'rest')
  return {
    sessions: logged.length, firstDay: week, lastDay: through(week, 6), progress, next, restToday, hasPlan,
  }
}

export const weekTitle = () => getLang().startsWith('pt') ? 'Minha semana com Buddy' : 'My week with Buddy'

// An open summary rolls over at local midnight and when a reminder pause ends. Returning from
// a suspended tab also refreshes the clock immediately.
function useSummaryClock(pauseUntil, expiresAt) {
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    let timer
    function refresh() {
      const instant = Date.now()
      setNow(instant)
      const midnight = new Date(instant)
      midnight.setHours(24, 0, 0, 0)
      const changeAt = Math.min(midnight.getTime(),
        pauseUntil > instant ? pauseUntil : Infinity,
        expiresAt > instant ? expiresAt : Infinity)
      clearTimeout(timer)
      timer = setTimeout(refresh, changeAt - instant)
    }
    refresh()
    document.addEventListener('visibilitychange', refresh)
    return () => {
      clearTimeout(timer)
      document.removeEventListener('visibilitychange', refresh)
    }
  }, [pauseUntil, expiresAt])
  return now
}

function progressText(progress, pt) {
  if (!progress) return pt ? 'Sem meta semanal definida.' : 'No weekly goal set.'
  if (!progress.left) return pt ? 'Meta da semana concluída.' : 'Weekly goal complete.'
  if (progress.done >= progress.of) {
    return pt ? 'Você chegou ao número previsto, e o plano ainda tem uma sessão em aberto.'
      : 'You reached the planned count, and the plan still has a workout open.'
  }
  const count = fmtNum(progress.left)
  return pt ? (progress.left === 1 ? 'Falta 1 treino para a meta da semana.' : `Faltam ${count} treinos para a meta da semana.`)
    : (progress.left === 1 ? '1 workout left this week.' : `${count} workouts left this week.`)
}

function reminderText(S, now, pauseUntil, pt) {
  if (pauseUntil > now) return pt ? `Pausados até ${fmtChatTimestamp(pauseUntil, now)}` : `Paused until ${fmtChatTimestamp(pauseUntil, now)}`
  if (S.reminder?.on) return S.reminder.time || '08:00'
  const checkin = reminderOf(S)
  if (checkin.on && Object.keys(checkin.items).length) return pt ? 'Lembretes de check-in ativos' : 'Check-in reminders on'
  return t('Off')
}

function chooseNextStep(active, { next, restToday, hasPlan }, ready, today, pt) {
  if (active) return {
    action: 'resume', routines: [], title: active.name || (pt ? 'Treino em andamento' : 'Workout in progress'),
    detail: pt ? 'Continue de onde parou.' : 'Pick up where you left off.',
    label: pt ? 'Retomar treino' : 'Resume workout',
  }
  const routine = !next && !restToday && !hasPlan ? ready[0] : null
  if (next || routine) {
    const routines = next?.routines || [routine]
    const todayWorkout = next?.iso === today
    const schedule = next ? fmtDate(next.iso, true) : (pt ? 'Sua rotina ainda está sem data.' : 'Your routine is ready to schedule.')
    return {
      action: todayWorkout ? 'start' : 'preview', routines, title: routines.map(item => item.name).join(' + '),
      detail: todayWorkout ? (pt ? 'No plano de hoje.' : 'On today’s plan.') : schedule,
      label: todayWorkout ? (pt ? 'Iniciar treino de hoje' : 'Start today’s workout')
        : (pt ? 'Ver treino sugerido' : 'Preview suggested workout'),
    }
  }
  return {
    action: 'plan', routines: [], label: pt ? 'Abrir meu plano' : 'Open my plan',
    title: ready.length ? (pt ? 'Revise os dias de treino' : 'Review your training days')
      : (pt ? 'Monte sua primeira rotina' : 'Create your first routine'),
    detail: pt ? 'Escolha uma rotina e encaixe no plano da semana.' : 'Choose a routine and add it to your weekly plan.',
  }
}

export default function BudBoostWeek() {
  const S = useStore(state => state.S)
  const profileId = useStore(state => state.user?.id)
  const appAccess = useStore(currentAppAccess)
  const monthlyAllowed = appAccess?.tier !== 'free'
  const progressNoticeUser = useStore(state => state.config?.buddyProgressPush === true ? state.user?.id : null)
  const progressContactUser = useStore(buddyProgressContactOwner)
  const progressContactServer = useStore(state => state.sync?.server)
  const progressEmailAvailable = useStore(state => state.config?.buddyProgressEmail === true)
  const progressWhatsAppAvailable = useStore(state => state.config?.buddyProgressWhatsApp === true)
  const triedUnavailable = useRef(false)
  const entryConfigRequest = useRef(null)
  const refreshContactConfig = useCallback(() => {
    const store = useStore.getState()
    if (progressContactUser && buddyProgressContactOwner(store) === progressContactUser &&
        store.sync.server === progressContactServer) return store.refreshConfig?.()
  }, [progressContactUser, progressContactServer])
  useEffect(() => {
    triedUnavailable.current = false
    entryConfigRequest.current = refreshContactConfig()
  }, [refreshContactConfig])
  const onProgressUnavailable = useCallback(() => {
    if (triedUnavailable.current) return
    triedUnavailable.current = true
    // A config request already in flight may predate the channel's 404.
    void Promise.resolve(entryConfigRequest.current).then(refreshContactConfig)
  }, [refreshContactConfig])
  const nav = useNavigate()
  const [params] = useSearchParams()
  const noticePeriod = params.get('period')
  const noticeStart = params.get('start')
  useLang()
  const pt = getLang().startsWith('pt')
  const goalTextId = useId()
  const pauseUntil = S.reminderPolicy?.pauseUntil
  const validPause = Number.isSafeInteger(pauseUntil) && pauseUntil <= 8.64e15 ? pauseUntil : 0
  const now = useSummaryClock(validPause, appAccess?.expiresAt)
  const today = isoOf(new Date(now))
  const summary = weekOverview(S, today)
  const { sessions, firstDay, lastDay, progress, restToday } = summary
  const ready = (S.routines || []).filter(readyRoutine)
  const step = chooseNextStep(S.active, summary, ready, today, pt)
  const returnDay = buddyReturnDay(S, today)
  const canAdapt = !S.active && !restToday && ready.length > 0
  const returnPreference = delay => {
    const store = useStore.getState()
    const preference = store.user?.id === profileId && buddyReturnPreference(store.S, todayISO(), returnDay, delay)
    const toast = useUI.getState().toast
    if (!preference) {
      return toast(pt ? 'A sugestão mudou. Confira a Central novamente.' : 'The suggestion changed. Check your week again.')
    }
    store.update(state => { state.buddyReturn = preference })
    toast(delay === null
      ? (pt ? 'Sugestão ocultada até o próximo treino registrado.' : 'Suggestion hidden until your next logged workout.')
      : (pt ? `Sugestão adiada por ${delay} dias.` : `Suggestion put off for ${delay} days.`))
  }
  const openNext = () => {
    if (step.action === 'resume') return nav('/workout')
    if (step.action === 'plan') return nav('/plan')
    const ids = step.routines.map(routine => routine.id)
    const start = step.action === 'start' ? startOrPreview : previewSheet
    const current = useStore.getState()
    const account = current.user
    const sameAccount = store => profileId && account?.id === profileId && store.user === account &&
      store.ready && !store.tourSandbox && !store.sync?.held && !store.sync?.auth
    if (!sameAccount(current)) return start(ids)
    return start(ids, () => {
      const store = useStore.getState()
      if (sameAccount(store) && store.S.active?.routineIds?.some(id => ids.includes(id))) {
        recordBuddySummaryActivity('next-workout-start', profileId)
      }
    })
  }
  const sessionCount = fmtNum(sessions)
  const sessionsLabel = pt ? (sessions === 1 ? '1 treino registrado' : `${sessionCount} treinos registrados`)
    : (sessions === 1 ? '1 workout logged' : `${sessionCount} workouts logged`)
  const goalTitle = pt ? 'Meta da semana' : 'Weekly goal'

  return <>
    <div className="hdr">
      <button type="button" className="iconbtn" data-back="/home" aria-label={t('Home')} onClick={() => nav('/home')}><Icon name="chevronLeft" /></button>
      <h1>{weekTitle()}</h1>
    </div>
    <section className="card" aria-label={pt ? 'Resumo semanal' : 'Weekly recap'}>
      <CardHead icon="chart" tint="var(--acc)" title={sessionsLabel} sub={fmtDateRange(firstDay, lastDay, false, new Date(now))} />
      {progress && <>
        <div className="row between" style={{ flexWrap: 'wrap', rowGap: 4 }}>
          <span>{goalTitle}</span><strong>{fmtNum(Math.min(progress.done, progress.of))} / {fmtNum(progress.of)}</strong>
        </div>
        <progress style={{ width: '100%', accentColor: 'var(--acc)' }} aria-label={goalTitle} aria-describedby={goalTextId}
          value={Math.min(progress.done, progress.of)} max={progress.of} />
      </>}
      <p id={goalTextId} className="small muted">{progressText(progress, pt)}</p>
      <Button icon="target" onClick={() => nav('/settings/plan')}>{t('Plan & schedule')}</Button>
    </section>
    <section className="card" aria-label={pt ? 'Próximo passo do Buddy' : 'Your next step with Buddy'}>
      <Buddy compact />
      <CardHead eyebrow={pt ? 'Próximo passo' : 'Next step'} title={step.title} sub={step.detail}
        titleProps={{ role: 'heading', 'aria-level': 2 }} />
      {restToday && !S.active && <p className="small muted">{pt ? 'O descanso de hoje está mantido.' : 'Today remains a rest day.'}</p>}
      <Button variant="primary" icon={step.action === 'start' || step.action === 'resume' ? 'play' : 'calendar'} onClick={openNext}>{step.label}</Button>
      {canAdapt && !returnDay && <Button icon="clock" onClick={() => {
        const id = step.routines[0]?.id
        nav('/adapt-workout' + (id ? '?routineId=' + encodeURIComponent(id) : ''))
      }}>{pt ? 'Adaptar treino ao meu dia' : 'Fit a workout into my day'}</Button>}
    </section>
    {returnDay && <BuddyReturn pt={pt} routineId={step.routines[0]?.id} canAdapt={canAdapt} onPreference={returnPreference} />}
    <BuddyRoutineReview S={S} today={today} appAccess={appAccess} pt={pt} />
    <BuddyProgressReport key={`${noticePeriod}:${noticeStart}`} S={S} today={today} pt={pt}
      noticePeriod={noticePeriod} noticeStart={noticeStart} />
    {progressNoticeUser && <BuddyProgressNotificationSettings key={'push:' + progressNoticeUser} userId={progressNoticeUser} pt={pt} monthlyAllowed={monthlyAllowed} />}
    {progressContactUser && (progressEmailAvailable
      ? <BuddyProgressEmailSettings key={JSON.stringify(['email', progressContactUser, progressContactServer])}
        userId={progressContactUser} pt={pt} monthlyAllowed={monthlyAllowed} onUnavailable={onProgressUnavailable} />
      : <BuddyProgressPausedSubscription channel="email" pt={pt} />)}
    {progressContactUser && (progressWhatsAppAvailable
      ? <BuddyProgressWhatsAppSettings key={JSON.stringify(['whatsapp', progressContactUser, progressContactServer])}
        userId={progressContactUser} pt={pt} monthlyAllowed={monthlyAllowed} onUnavailable={onProgressUnavailable} />
      : <BuddyProgressPausedSubscription channel="whatsapp" pt={pt} />)}
    <section className="card">
      <CardHead icon="bell" title={t('Reminders')}
        sub={<span role="status">{reminderText(S, now, validPause, pt)}</span>} />
      <Button icon="bell" onClick={() => nav('/settings/reminders')}>{pt ? 'Gerenciar lembretes' : 'Manage reminders'}</Button>
    </section>
  </>
}
