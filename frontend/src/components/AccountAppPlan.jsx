import { useEffect, useMemo, useRef, useState } from 'react'
import { dateLocale, getLang, useLang } from '../lib/i18n.js'
import { currentAppAccess } from '../lib/plan-exercise-access.js'
import { workoutsWithAccessIssue } from '../lib/plan-history-access.js'
import { useStore } from '../store/useStore.js'
import DailyWorkoutQuota from './DailyWorkoutQuota.jsx'
import { useOnline } from './ServerSync.jsx'
import { Button, Row, Section } from './ui.jsx'

const UNRESTRICTED = { exerciseCatalog: 'full', historyDays: null, dailyExerciseLimit: null }
const validLimit = value => value === null || (Number.isSafeInteger(value) && value > 0)
const validExpiry = value => Number.isSafeInteger(value) && value > 0 && value <= 8.64e15
const unavailable = sync => sync?.held || sync?.auth || sync?.status === 'held' || sync?.status === 'auth'
const needsSignIn = (sync, config) => sync?.auth || sync?.status === 'auth' || config?.signed_in === false
const authorized = store => store.ready === true && !store.tourSandbox && !unavailable(store.sync) && !needsSignIn(store.sync, store.config)
const signedConfig = config => config?.signed_in === true && config.appAccessSync === true

function effectivePlan(config, access) {
  if (signedConfig(config) && config.appAccess == null) return UNRESTRICTED
  if (!access || !['free', 'essential'].includes(access.tier) || !['basic', 'full'].includes(access.exerciseCatalog) ||
      !validLimit(access.historyDays) || !validLimit(access.dailyExerciseLimit)) return null
  return access
}

function usePlanExpiry(expiresAt) {
  const [clock, setClock] = useState(0)
  useEffect(() => {
    const remaining = expiresAt - Date.now()
    if (!validExpiry(expiresAt) || remaining <= 0) return
    // A cycle can last longer than the largest timeout supported by the browser.
    const timer = setTimeout(() => setClock(value => value + 1), Math.min(remaining, 2_147_483_647))
    return () => clearTimeout(timer)
  }, [expiresAt, clock])
}

function AppPlan({ userId, server, onExport, onReviewWorkouts, onManageSubscriptions }) {
  const pt = getLang().startsWith('pt')
  const title = pt ? 'Meu plano' : 'My app plan'
  const sync = useStore(store => store.sync)
  const ready = useStore(store => store.ready)
  const config = useStore(store => store.config)
  const access = useStore(currentAppAccess)
  const signIn = needsSignIn(sync, config)
  const blocked = unavailable(sync) || signIn
  const available = ready === true && !blocked
  const online = useOnline()
  const plan = available ? effectivePlan(config, access) : null
  const offline = !online || sync?.offline || sync?.status === 'offline'
  const cached = plan && (offline || (plan !== UNRESTRICTED && (!signedConfig(config) || config.appAccess?.userId !== userId)))
  const [refreshState, setRefreshState] = useState('idle')
  const session = useRef(null)
  const refreshing = useRef(null)
  usePlanExpiry(plan?.expiresAt)
  const workouts = useStore(store => available ? store.S?.workouts : null)
  const issue = available ? sync?.workoutAccessIssue : null
  const showReview = useMemo(() => workoutsWithAccessIssue(workouts, issue).length > 0, [workouts, issue])

  useEffect(() => {
    let active = true
    const owns = store => store.user?.id === userId && store.sync?.server === server && !store.tourSandbox
    const current = () => active && owns(useStore.getState())
    const unsubscribe = useStore.subscribe(store => { if (!owns(store)) active = false })
    session.current = current
    return () => { active = false; unsubscribe() }
  }, [userId, server])

  async function refresh() {
    const current = session.current
    const store = useStore.getState()
    if (!current?.() || !authorized(store) || refreshing.current || !online) return
    refreshing.current = current
    setRefreshState('loading')
    const finish = state => {
      if (current()) setRefreshState(authorized(useStore.getState()) ? state : 'idle')
    }
    try {
      const result = await store.refreshConfig()
      const valid = signedConfig(result) && (result.appAccess == null || result.appAccess.userId === userId)
      finish(valid ? 'updated' : 'error')
    } catch {
      finish('error')
    } finally {
      if (refreshing.current === current) refreshing.current = null
    }
  }

  const notify = fn => () => {
    if (session.current?.() && authorized(useStore.getState())) fn()
  }

  if (blocked) return <Section title={title}>
    <Row icon="lock" title={pt ? 'Acesso indisponível no momento' : 'Access is currently unavailable'}
      subtitle={signIn
        ? (pt ? 'Entre novamente para consultar seu plano.' : 'Sign in again to view your app plan.')
        : (pt ? 'Confirme o que fazer com os dados deste aparelho para continuar.' : 'Confirm how to handle this device’s data to continue.')} />
  </Section>

  const appTier = plan === UNRESTRICTED ? (pt ? 'Acesso atual' : 'Current access')
    : plan?.tier === 'free' ? (pt ? 'Grátis' : 'Free') : (pt ? 'Acesso Essencial' : 'Essential access')
  const daily = plan?.dailyExerciseLimit
  const days = plan?.historyDays
  const status = plan ? (cached ? (pt ? 'Última situação disponível neste aparelho.' : 'Last status available on this device.') : null)
    : (pt ? 'Acesso ao app ainda não confirmado.' : 'App access has not been confirmed yet.')
  const expiry = validExpiry(plan?.expiresAt) ? new Date(plan.expiresAt) : null
  const flex = { display: 'flex', flexWrap: 'wrap', gap: 8, padding: '12px 16px' }

  return <Section title={title} footer={available
    ? (pt ? 'Você pode registrar treinos e consultar o histórico sem usar IA. A exportação inclui todo o histórico salvo.'
      : 'You can log workouts and view history without AI. Exports include all saved history.') : undefined}>
    <div role="status" className="small" style={{ padding: '12px 16px' }}>
      {plan && <strong>{appTier}</strong>}
      {status && <div>{status}</div>}
    </div>
    {plan && <>
      <Row title={pt ? 'Catálogo de exercícios' : 'Exercise catalogue'}
        value={plan.exerciseCatalog === 'basic' ? (pt ? 'Básico' : 'Basic') : (pt ? 'Completo' : 'Full')} />
      <Row title={pt ? 'Histórico de treinos' : 'Workout history'}
        value={days == null ? (pt ? 'Completo' : 'Full')
          : (pt ? (days === 1 ? 'Último dia' : `Últimos ${days} dias`) : (days === 1 ? 'Last day' : `Last ${days} days`))} />
      <Row title={pt ? 'Limite diário de exercícios' : 'Daily exercise limit'}
        value={daily == null ? (pt ? 'Sem limite' : 'Unlimited') : (pt ? `${daily} por dia` : `${daily} per day`)} />
      {daily != null && <div style={{ padding: '12px 16px' }}><DailyWorkoutQuota /></div>}
      {expiry && <Row title={pt ? 'Acesso até' : 'Access until'}
        subtitle={<time dateTime={expiry.toISOString()}>{expiry.toLocaleDateString(dateLocale(), { dateStyle: 'long' })}</time>} />}
    </>}
    {available && <>
      <div style={flex}>
        <Button type="button" size="sm" icon="reset" disabled={!online || refreshState === 'loading'}
          aria-busy={refreshState === 'loading'} onClick={refresh}>
          {refreshState === 'loading' ? (pt ? 'Atualizando plano…' : 'Refreshing plan…') : (pt ? 'Atualizar plano' : 'Refresh plan')}
        </Button>
        {onExport && <Button type="button" size="sm" icon="download" onClick={notify(onExport)}>
          {pt ? 'Exportar dados' : 'Export data'}
        </Button>}
        {showReview && onReviewWorkouts && <Button type="button" size="sm" onClick={notify(onReviewWorkouts)}>
          {pt ? 'Ver treinos a ajustar' : 'Review workouts to fix'}
        </Button>}
        {onManageSubscriptions && <Button type="button" size="sm" onClick={notify(onManageSubscriptions)}>
          {pt ? 'Gerenciar assinaturas' : 'Manage subscriptions'}
        </Button>}
      </div>
      {refreshState === 'updated' && <p role="status" className="small" style={{ padding: '0 16px 12px', margin: 0 }}>
        {pt ? 'Plano atualizado.' : 'Plan refreshed.'}
      </p>}
      {refreshState === 'error' && <p role="alert" className="small" style={{ padding: '0 16px 12px', margin: 0 }}>
        {pt ? 'Não foi possível atualizar o plano. Tente de novo.' : 'Could not refresh your plan. Try again.'}
      </p>}
    </>}
  </Section>
}

export default function AccountAppPlan({ onExport, onReviewWorkouts, onManageSubscriptions }) {
  const userId = useStore(store => store.user?.id)
  const server = useStore(store => store.sync?.server)
  const sandbox = useStore(store => store.tourSandbox)
  useLang()
  if (typeof userId !== 'string' || !userId || sandbox) return null
  return <AppPlan key={JSON.stringify([userId, server])} {...{ userId, server, onExport, onReviewWorkouts, onManageSubscriptions }} />
}
