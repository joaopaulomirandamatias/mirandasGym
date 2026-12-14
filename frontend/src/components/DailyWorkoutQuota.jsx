import { useEffect, useMemo, useState } from 'react'
import { dailyWorkoutUsage } from '../../../api/coach/core/workout-access.js'
import { useStore } from '../store/useStore.js'
import { api } from '../lib/api.js'
import { canonicalExId } from '../lib/exercises.js'
import { todayISO } from '../lib/format.js'
import { getLang, useLang } from '../lib/i18n.js'
import { currentAppAccess } from '../lib/plan-exercise-access.js'

function validUsage(value, date, limit) {
  return value?.date === date && value.limit === limit && Number.isSafeInteger(value.used) && value.used >= 0 &&
    value.remaining === Math.max(0, limit - value.used)
}

function usageText({ used, limit, remaining }, pt) {
  if (pt) return `${used} de ${limit} exercícios · ${remaining} ${remaining === 1 ? 'vaga restante' : 'vagas restantes'}`
  return `${used} of ${limit} exercises · ${remaining} ${remaining === 1 ? 'slot left' : 'slots left'}`
}

function Quota({ date, limit, status }) {
  const workouts = useStore(s => s.S.workouts)
  const lastSynced = useStore(s => s.sync?.lastSynced)
  const [online, setOnline] = useState(() => navigator.onLine !== false)
  const [serverUsage, setServerUsage] = useState(null)
  const localUsage = useMemo(() => dailyWorkoutUsage(workouts, date, { canonicalId: canonicalExId, limit }),
    [workouts, date, limit])
  const canCheck = !!localUsage && online && status !== 'offline'

  useEffect(() => {
    const connectionChanged = () => setOnline(navigator.onLine !== false)
    window.addEventListener('online', connectionChanged)
    window.addEventListener('offline', connectionChanged)
    return () => {
      window.removeEventListener('online', connectionChanged)
      window.removeEventListener('offline', connectionChanged)
    }
  }, [])

  // Recheck alongside the normal account sync, so another device's save updates this count too.
  useEffect(() => {
    if (!canCheck) {
      setServerUsage(null)
      return
    }
    let current = true
    api('/api/workouts/daily-quota?' + new URLSearchParams({ date })).then(
      value => {
        if (current) setServerUsage(validUsage(value, date, limit) ? { value, lastSynced } : null)
      },
      error => {
        if (current) setServerUsage(error?.status === 404 && error.code === 'workout-quota-unavailable'
          ? { unavailable: true, lastSynced, limit } : null)
      },
    )
    return () => { current = false }
  }, [canCheck, date, lastSynced, limit])

  if (!localUsage) return null
  const remote = canCheck && serverUsage?.lastSynced === lastSynced ? serverUsage : null
  if (remote?.unavailable && remote.limit === limit) return null
  const confirmed = remote?.value?.limit === limit ? remote.value : null
  const pt = getLang().startsWith('pt')

  return <aside className="card small" aria-label={pt ? 'Cota diária de exercícios' : 'Daily exercise quota'}>
    <strong>{pt ? 'Cota diária do plano Grátis' : 'Free plan daily exercise quota'}</strong>
    <div aria-live="polite">
      {confirmed && <div>{pt ? 'Sincronizado' : 'Synced'} · {usageText(confirmed, pt)}</div>}
      {(!confirmed || confirmed.used !== localUsage.used) && <div>{pt ? 'Neste aparelho' : 'On this device'} · {usageText(localUsage, pt)}</div>}
    </div>
    <div className="muted">{pt ? 'Exercícios repetidos contam uma vez na data do treino.' : 'Repeated exercises count once on the workout date.'}</div>
  </aside>
}

export default function DailyWorkoutQuota({ date = todayISO() }) {
  useLang()
  const access = useStore(currentAppAccess)
  const status = useStore(s => s.sync?.status)
  const accountBlocked = useStore(s => !!(s.sync?.held || s.sync?.auth || s.tourSandbox))
  const server = useStore(s => s.sync?.server)
  const ready = useStore(s => s.ready)
  const limit = access?.dailyExerciseLimit
  if (ready === false || accountBlocked || status === 'held' || status === 'auth' || !Number.isSafeInteger(limit) || limit < 1) return null
  return <Quota key={JSON.stringify([server, access.userId, date])} date={date} limit={limit} status={status} />
}
