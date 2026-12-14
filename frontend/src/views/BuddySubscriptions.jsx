import { useEffect, useId, useRef, useState } from 'react'
import { Link, useLocation } from 'react-router-dom'
import { api } from '../lib/api.js'
import { asaasSandboxLink } from '../lib/asaas-checkout.js'
import { confirmSheet } from '../sheets.jsx'
import { currentAppAccess } from '../lib/plan-exercise-access.js'
import { useStore } from '../store/useStore.js'
import { Button } from '../components/ui.jsx'
import Icon from '../components/Icon.jsx'
import './buddy-subscriptions.css'

const endpoint = '/api/billing/buddy/subscriptions'
const reais = new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' })
const count = new Intl.NumberFormat('pt-BR')
const date = new Intl.DateTimeFormat('pt-BR', { dateStyle: 'medium', timeZone: 'America/Sao_Paulo' })
const kinds = { individual: 'Individual', group: 'Grupo de amigos' }
const statuses = {
  none: 'Sem assinatura.',
  creating: 'Criando checkout de teste.',
  ready: 'Checkout disponível. Aguardando pagamento de teste.',
  reconciling: 'Aguardando a confirmação do Asaas.',
  review: 'O Asaas ainda precisa confirmar a cobrança.',
  active: 'Assinatura ativa.',
  cancelled: 'Renovação cancelada.',
  'checkout-cancelled': 'Checkout cancelado.',
  expired: 'Ciclo encerrado.',
  reversed: 'Cobrança revertida pelo Asaas.',
}
const errors = {
  'billing-unavailable': 'Esta conta ainda não tem acesso às assinaturas de teste.',
  'billing-checkout-pending': 'Já existe um checkout em andamento. Atualize a situação antes de tentar novamente.',
  'billing-active-subscription': 'Já existe uma assinatura para esta modalidade.',
  'billing-provider-unavailable': 'Não foi possível confirmar a situação no Asaas. Atualize a situação antes de tentar novamente.',
  'billing-subscription-changed': 'O checkout ou a assinatura mudou. Atualize a situação antes de cancelar.',
  'rate-limited': 'Aguarde alguns minutos antes de tentar novamente.',
}

const providerAvailable = data => data.providerAvailable === true || !Object.hasOwn(data, 'providerAvailable')

function SubscriptionCard({ kind, subscription, plans, busy, canManage, onStart, onCancel }) {
  const id = useId()
  const plan = plans.find(offer => offer.id === subscription.planId)
  const checkoutUrl = asaasSandboxLink(subscription.checkoutUrl)
  const link = canManage && !busy && subscription.status === 'ready' && checkoutUrl
  const status = subscription.status === 'ready' && (!canManage || !checkoutUrl)
    ? 'Checkout em andamento.'
    : Object.hasOwn(statuses, subscription.status) ? statuses[subscription.status] : null
  const expires = Number.isFinite(subscription.expiresAt) && new Date(subscription.expiresAt)
  return <section className="card buddy-subscription" aria-labelledby={id}>
    <div>
      <h2 id={id}>{kinds[kind]}</h2>
      {plan && subscription.status !== 'none' && <p className="small muted">{plan.label}</p>}
      {status && <p role="status">{status}</p>}
      {expires && <p className="small muted">Fim do ciclo em <time dateTime={expires.toISOString()}>{date.format(expires)}</time>.</p>}
    </div>
    {link && <a className="btn primary" href={link}>Abrir checkout no Asaas Sandbox</a>}
    {canManage && subscription.canCancelCheckout === true && typeof subscription.revision === 'string' && <div>
      <Button type="button" variant="ghost" disabled={busy} onClick={() => onCancel(kind, subscription.revision, 'checkout')}>
        Cancelar checkout
      </Button>
    </div>}
    {canManage && subscription.canCancel === true && typeof subscription.revision === 'string' && <div>
      <Button type="button" variant="ghost" disabled={busy} onClick={() => onCancel(kind, subscription.revision)}>
        Cancelar renovação
      </Button>
    </div>}
    {canManage && subscription.canStartCheckout === true && !link && !!plans.length && <ul className="buddy-subscription-offers">
      {plans.map(offer => <li key={offer.id}>
        <div>
          <strong>{offer.label}</strong>
          <p className="small muted">{offer.credits === 0
            ? 'Acesso ao app, sem créditos de IA incluídos'
            : `${count.format(offer.credits)} créditos por mês`} · {reais.format(offer.amountCents / 100)} por mês</p>
        </div>
        <Button type="button" variant="primary" disabled={busy} onClick={() => onStart(offer.id)}>
          Criar checkout de teste
        </Button>
      </li>)}
    </ul>}
  </section>
}

export default function BuddySubscriptions() {
  const fromAccount = useLocation().state?.fromAccount === true
  const backTo = fromAccount ? '/settings/account' : '/buddy'
  const [data, setData] = useState(null)
  const [busy, setBusy] = useState(true)
  const [error, setError] = useState('')
  const [needsRefresh, setNeedsRefresh] = useState(false)
  const pending = useRef(null)
  const mounted = useRef(false)
  const allowChanges = useRef(false)

  async function request(path = '', body) {
    if (pending.current || !mounted.current || (body && !allowChanges.current)) return
    const controller = new AbortController()
    pending.current = controller
    setBusy(true)
    setError('')
    if (body?.action === 'checkout') {
      setData(previous => {
        if (!previous) return previous
        const subscriptions = { ...previous.subscriptions }
        subscriptions[body.kind] = { ...subscriptions[body.kind], status: 'reconciling', checkoutUrl: undefined }
        return { ...previous, subscriptions }
      })
    }
    const options = body ? { method: 'POST', body: JSON.stringify(body) } : {}
    try {
      const next = await api(endpoint + path, { ...options, signal: controller.signal })
      if (next?.mode !== 'sandbox' || !Array.isArray(next.plans) || !next.subscriptions) throw new Error('Invalid billing snapshot')
      if (!controller.signal.aborted) {
        allowChanges.current = providerAvailable(next)
        setNeedsRefresh(false)
        setData(next)
        const store = useStore.getState()
        if (currentAppAccess(store)) store.refreshConfig()
      }
    } catch (cause) {
      if (!controller.signal.aborted) {
        const code = cause.data?.code
        if (cause.status === 401 || cause.status === 403 || cause.status === 404) {
          allowChanges.current = false
          setData(null)
        } else if (cause.status === 503 || code === 'billing-provider-unavailable') {
          allowChanges.current = false
          setNeedsRefresh(true)
        }
        setError(Object.hasOwn(errors, code) ? errors[code] : 'Não foi possível atualizar as assinaturas de teste.')
      }
    } finally {
      if (pending.current === controller) {
        pending.current = null
        setBusy(false)
      }
    }
  }

  useEffect(() => {
    mounted.current = true
    request()
    return () => { mounted.current = false; allowChanges.current = false; pending.current?.abort(); pending.current = null }
  }, [])

  function cancel(kind, revision, action = 'renewal') {
    if (!allowChanges.current) return
    const isCheckout = action === 'checkout'
    confirmSheet({
      title: isCheckout ? 'Cancelar o checkout?' : 'Cancelar a renovação?',
      message: isCheckout ? 'Se o pagamento já tiver sido confirmado, o BudBoost mantém a compra.' :
        'Se houver um ciclo pago em vigor, o acesso e os créditos desse ciclo ficam disponíveis até o vencimento.',
      confirmText: isCheckout ? 'Cancelar checkout' : 'Cancelar renovação',
      danger: true,
      onConfirm: () => request('/cancel', { kind, revision, ...(isCheckout ? { action } : {}) }),
    })
  }

  const readOnly = data && !providerAvailable(data)
  const canManage = !!data && !readOnly && !needsRefresh
  return <div className="narrow">
    <header className="hdr">
      <Link className="iconbtn" to={backTo} data-back={backTo} aria-label={fromAccount ? 'Voltar à conta' : 'Voltar ao Buddy'}><Icon name="chevronLeft" /></Link>
      <h1>Assinaturas de teste do Buddy</h1>
    </header>
    <section className="card buddy-subscription">
      {canManage && data.plans.length > 0 && <p>Use apenas dados de teste no Asaas Sandbox. Os benefícios do plano são liberados após a confirmação da cobrança.</p>}
      {readOnly ? <p>Você pode consultar suas assinaturas. Os benefícios dos ciclos pagos confirmados continuam disponíveis até o vencimento. Compras e cancelamentos estão temporariamente indisponíveis.</p>
        : data && !data.plans.length && <p>Novas assinaturas estão indisponíveis para esta conta.</p>}
      {error && <p role="alert">{error}</p>}
      <Button type="button" disabled={busy} onClick={() => request()}>{busy ? 'Consultando…' : 'Atualizar situação'}</Button>
    </section>
    {data && Object.keys(kinds).map(kind => {
      const subscription = data.subscriptions[kind]
      const plans = data.plans.filter(plan => plan.kind === kind)
      if (!subscription || !plans.length && subscription.status === 'none') return null
      return <SubscriptionCard key={kind} kind={kind} subscription={subscription} plans={plans} busy={busy} canManage={canManage}
        onStart={planId => request('', { planId })} onCancel={cancel} />
    })}
  </div>
}
