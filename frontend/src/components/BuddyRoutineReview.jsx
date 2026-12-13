import { useNavigate } from 'react-router-dom'
import { useStore } from '../store/useStore.js'
import { useUI } from '../store/useUI.js'
import { fmtDate, fmtNum, todayISO } from '../lib/format.js'
import { currentAppAccess } from '../lib/plan-exercise-access.js'
import { buddyRoutineReview } from '../lib/buddy-routine-review.js'
import { confirmSheet } from '../sheets.jsx'
import CardHead from './CardHead.jsx'
import { Button, Row } from './ui.jsx'

const STATUS = {
  done: ['Feito no dia', 'Done that day'],
  partial: ['Parte feita', 'Partially done'],
  open: ['Em aberto', 'Still open'],
  planned: ['Agendado', 'Scheduled'],
  excused: ['Dia justificado', 'Excused'],
  extra: ['Fora da agenda', 'Outside the schedule'],
}

export default function BuddyRoutineReview({ S, today, appAccess, pt }) {
  const nav = useNavigate()
  const { days, suggestion } = buddyRoutineReview(S, today, appAccess)
  if (!days.length) return null

  const openRoutine = suggestion?.routineId ?? days.slice().reverse().find(day => day.status === 'open' && day.routines.length === 1)?.routines[0].id
  const title = pt ? 'Revisão da rotina' : 'Routine review'

  const reviewChange = () => {
    const { from, to, routineId, name } = suggestion
    const profileId = useStore.getState().user?.id
    confirmSheet({
      title: pt ? 'Encaixar este treino?' : 'Schedule this workout?',
      message: pt
        ? `Adicionar ${name} em ${fmtDate(to, true)} só nesta data?`
        : `Add ${name} to ${fmtDate(to, true)} for this date only?`,
      confirmText: pt ? 'Confirmar data' : 'Confirm date',
      onConfirm: () => {
        const store = useStore.getState()
        let added = false
        if (store.user?.id === profileId) store.update(state => {
          const next = buddyRoutineReview(state, todayISO(), currentAppAccess(store)).suggestion
          if (next?.from !== from || next?.to !== to || next?.routineId !== routineId) return
          state.dayPlan = { ...state.dayPlan, [to]: routineId }
          added = true
        })
        useUI.getState().toast(added
          ? (pt ? 'Treino adicionado à agenda.' : 'Workout added to your schedule.')
          : (pt ? 'A agenda mudou. Confira as sugestões atualizadas.' : 'Your schedule changed. Check the updated suggestions.'))
      },
    })
  }

  return <section className="card" aria-label={title}>
    <CardHead icon="calendar" title={title} titleProps={{ role: 'heading', 'aria-level': 2 }}
      sub={pt ? 'Sua agenda atual e os treinos registrados nesta semana.' : 'Your current schedule and the workouts logged this week.'} />
    <div className="list">
      {days.map(day => {
        const label = day.routines.map(routine => routine.name).join(' + ')
        const logged = day.logged > 0 ? (pt ? `${fmtNum(day.logged)} no diário` : `${fmtNum(day.logged)} logged`) : ''
        return <Row key={day.iso} title={fmtDate(day.iso, true)}
          subtitle={[label, logged].filter(Boolean).join(' · ')} value={STATUS[day.status][pt ? 0 : 1]} />
      })}
    </div>
    {suggestion && <>
      <p className="small">
        <strong>{pt ? `Que tal encaixar ${suggestion.name} em ${fmtDate(suggestion.to, true)}?`
          : `How about fitting ${suggestion.name} in on ${fmtDate(suggestion.to, true)}?`}</strong>
      </p>
      {suggestion.occurrences > 0 && <p className="small muted">{pt
        ? `Seu histórico das quatro semanas anteriores mostra ${fmtNum(suggestion.occurrences)} ${suggestion.occurrences === 1 ? 'registro' : 'registros'} dessa rotina nesse dia da semana.`
        : `Your available history shows ${fmtNum(suggestion.occurrences)} ${suggestion.occurrences === 1 ? 'record' : 'records'} of this routine on that weekday across the previous four weeks.`}</p>}
      <Button icon="calendar" onClick={reviewChange}>{pt ? 'Rever encaixe' : 'Review date'}</Button>
    </>}
    {openRoutine && !S.active && <Button icon="clock" onClick={() => nav('/adapt-workout?routineId=' + encodeURIComponent(openRoutine))}>
      {pt ? 'Adaptar o treino pendente' : 'Adapt the open workout'}
    </Button>}
  </section>
}
