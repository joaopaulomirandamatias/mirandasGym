import { useId } from 'react'
import { useNavigate } from 'react-router-dom'
import { menuSheet } from '../sheets.jsx'
import CardHead from './CardHead.jsx'
import { Button } from './ui.jsx'

export default function BuddyReturn({ pt, routineId, canAdapt, onPreference }) {
  const nav = useNavigate()
  const titleId = useId()

  const title = pt ? 'Volta ao treino' : 'Getting back to training'
  const options = pt ? 'Opções da sugestão' : 'Suggestion options'
  const workoutPath = canAdapt ? '/adapt-workout' + (routineId ? '?routineId=' + encodeURIComponent(routineId) : '') : '/plan'
  const workoutLabel = canAdapt ? (pt ? 'Adaptar um treino' : 'Adapt a workout') : (pt ? 'Abrir meu plano' : 'Open my plan')
  const showOptions = () => menuSheet({
    title: options,
    items: [
      { icon: 'clock', label: pt ? 'Adiar 7 dias' : 'Snooze for 7 days', onClick: () => onPreference(7) },
      { icon: 'clock', label: pt ? 'Adiar 14 dias' : 'Snooze for 14 days', onClick: () => onPreference(14) },
      { icon: 'more', label: pt ? 'Ocultar até registrar um treino' : 'Hide until I log a workout', onClick: () => onPreference(null) },
    ],
  })

  return <section className="card" aria-labelledby={titleId}>
    <CardHead icon="play" title={title} titleProps={{ id: titleId, role: 'heading', 'aria-level': 2 }}
      sub={pt ? 'Escolha um treino que caiba no seu dia ou reveja a meta da semana.'
        : 'Choose a workout that fits your day or review your goal for the week.'} />
    <div className="row" style={{ flexWrap: 'wrap', gap: 8 }}>
      <Button type="button" variant="primary" icon={canAdapt ? 'clock' : 'calendar'} onClick={() => nav(workoutPath)}>{workoutLabel}</Button>
      <Button type="button" icon="target" onClick={() => nav('/settings/plan')}>{pt ? 'Rever meta semanal' : 'Review my weekly goal'}</Button>
      <Button type="button" icon="more" aria-haspopup="dialog" onClick={showOptions}>{options}</Button>
    </div>
  </section>
}
