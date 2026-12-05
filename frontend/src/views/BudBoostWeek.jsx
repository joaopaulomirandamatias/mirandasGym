import { useNavigate } from 'react-router-dom'
import { useStore } from '../store/useStore.js'
import { fmtDate, fmtNum, todayISO, weekKey, weekStartOf } from '../lib/format.js'
import { effectiveRoutines, nextTrainingDay } from '../lib/history.js'
import { workoutsLeft } from '../lib/week-left.js'
import { getLang, t } from '../lib/i18n.js'
import { previewSheet, startOrPreview } from '../components/StartSheets.jsx'
import { queueOf } from '../lib/queue.js'
import CardHead from '../components/CardHead.jsx'
import Icon from '../components/Icon.jsx'
import { Button } from '../components/ui.jsx'

export function weekOverview(S, today = todayISO()) {
  const weekStart = weekStartOf(S)
  const week = weekKey(today, weekStart)
  const logged = S.workouts.filter(workout => workout.d && weekKey(workout.d, weekStart) === week)
  const doneToday = new Set(logged.filter(workout => workout.d === today)
    .flatMap(workout => workout.routineIds?.length ? workout.routineIds : [workout.routineId]))
  const remainingQueue = queueOf(S)?.ids || []
  const plannedToday = effectiveRoutines(S, today).filter(routine => routine.ex?.length &&
    (!doneToday.has(routine.id) || remainingQueue.includes(routine.id)))
  return {
    sessions: logged.length,
    progress: workoutsLeft(S, today),
    next: plannedToday.length ? { iso: today, routines: plannedToday } : nextTrainingDay(S, today),
  }
}

export const weekTitle = () => getLang().startsWith('pt') ? 'Minha semana com Buddy' : 'My week with Buddy'

export default function BudBoostWeek() {
  const S = useStore(state => state.S)
  const nav = useNavigate()
  const today = todayISO()
  const { sessions, progress, next } = weekOverview(S, today)
  const pt = getLang().startsWith('pt')
  const complete = !!progress && progress.left === 0
  const active = !!S.active
  const todayWorkout = next?.iso === today
  const nextName = next?.routines.filter(routine => routine.ex?.length).map(routine => routine.name).join(' + ')
  const nextLabel = active ? t('Resume') : todayWorkout ? t('Start workout') : next ? t('Preview') : t('Plan & schedule')
  const openNext = () => {
    if (active) nav('/workout')
    else if (todayWorkout) startOrPreview(next.routines.map(routine => routine.id))
    else if (next) previewSheet(next.routines.filter(routine => routine.ex?.length).map(routine => routine.id))
    else nav('/plan')
  }

  return <>
    <div className="hdr">
      <button type="button" className="iconbtn" data-back="/home" aria-label={t('Home')} onClick={() => nav('/home')}><Icon name="chevronLeft" /></button>
      <h1>{weekTitle()}</h1>
    </div>
    <section className="card">
      <CardHead icon="chart" tint="var(--acc)" title={pt ? 'Treinos nesta semana' : 'Workouts this week'}
        sub={progress ? `${fmtNum(progress.done)} / ${fmtNum(progress.of)}` : fmtNum(sessions)} />
      {progress && <>
        <progress style={{ width: '100%', accentColor: 'var(--acc)' }} aria-label={t('Goal')}
          value={Math.min(progress.done, progress.of)} max={progress.of} />
        <p className="small muted">{complete
          ? (pt ? 'Meta da semana concluída.' : 'Weekly goal complete.')
          : (pt ? `${progress.left} para concluir o plano da semana.` : `${progress.left} to complete this week’s plan.`)}</p>
      </>}
      <Button icon="target" onClick={() => nav('/settings/plan')}>{t('Plan & schedule')}</Button>
    </section>
    <section className="card">
      <CardHead icon="calendar" title={pt ? 'Próximo treino' : 'Next workout'}
        sub={active ? t('In progress') : next ? `${fmtDate(next.iso)} · ${nextName}`
          : (pt ? 'Adicione um treino ao seu plano para organizar a semana.' : 'Add a workout to your plan to organize the week.')} />
      <Button variant="primary" icon={active || todayWorkout ? 'play' : 'calendar'} onClick={openNext}>{nextLabel}</Button>
      {!active && S.routines.some(routine => routine.ex?.length) && <Button icon="clock" onClick={() => {
        const id = next?.routines.find(routine => routine.ex?.length)?.id
        nav('/adapt-workout' + (id ? '?routineId=' + encodeURIComponent(id) : ''))
      }}>{pt ? 'Adaptar treino ao meu dia' : 'Fit a workout into my day'}</Button>}
    </section>
    <section className="card">
      <CardHead icon="bell" title={t('Reminders')}
        sub={S.reminder?.on ? S.reminder.time : t('Off')} />
      <Button icon="bell" onClick={() => nav('/settings/reminders')}>{t('Reminders')}</Button>
    </section>
  </>
}
