import { useEffect, useId, useRef, useState } from 'react'
import { Link, useLocation } from 'react-router-dom'
import { api } from '../lib/api.js'
import { asaasSandboxLink } from '../lib/asaas-checkout.js'
import { confirmSheet } from '../sheets.jsx'
import { Button } from '../components/ui.jsx'
import Icon from '../components/Icon.jsx'
import './personal-split.css'

const endpoint = '/api/billing/personal-split'
const reais = new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' })
const date = new Intl.DateTimeFormat('pt-BR', { dateStyle: 'medium', timeZone: 'UTC' })
const orderStatus = {
  creating: 'Preparando o checkout.',
  ready: 'Aguardando pagamento de teste.',
  pending: 'Aguardando confirmação da cobrança.',
  active: 'Assinatura ativa.',
  overdue: 'Cobrança em atraso.',
  review: 'O Asaas ainda está confirmando a situação.',
  expired: 'Checkout encerrado.',
  cancelling: 'Cancelamento solicitado.',
  cancelled: 'Pedido cancelado.',
  suspended: 'Assinatura suspensa.',
}
const chargeStatus = {
  PENDING: 'Aguardando pagamento',
  AWAITING_RISK_ANALYSIS: 'Em análise',
  AUTHORIZED: 'Pagamento autorizado',
  CONFIRMED: 'Pagamento confirmado',
  RECEIVED: 'Pagamento recebido',
  OVERDUE: 'Em atraso',
  REFUNDED: 'Estornada',
  PARTIALLY_REFUNDED: 'Estornada em parte',
  REFUND_REQUESTED: 'Estorno solicitado',
  REFUND_IN_PROGRESS: 'Estorno em andamento',
  CHARGEBACK_REQUESTED: 'Pagamento contestado',
  CHARGEBACK_DISPUTE: 'Contestação em análise',
  AWAITING_CHARGEBACK_REVERSAL: 'Aguardando resolução da contestação',
  DELETED: 'Cancelada',
}
const splitStatus = {
  PENDING: 'Pendente',
  PROCESSING: 'Em processamento',
  PROCESSING_REFUND: 'Estorno em andamento',
  AWAITING_CREDIT: 'Aguardando crédito',
  DONE: 'Liquidado',
  CANCELLED: 'Cancelado',
  REFUSED: 'Recusado',
  REFUNDED: 'Estornado',
  BLOCKED_BY_VALUE_DIVERGENCE: 'Bloqueado para conferência',
}
const errors = {
  'billing-unavailable': 'Esta conta não tem acesso ao piloto.',
  'billing-offer-invalid': 'Selecione uma oferta disponível.',
  'billing-offer-unavailable': 'A oferta não está mais disponível. Atualize a situação.',
  'billing-order-unavailable': 'O pedido não está mais disponível nesta conta.',
  'billing-checkout-pending': 'Já existe um pedido para esse acompanhamento. Atualize a situação antes de tentar novamente.',
  'billing-provider-unavailable': 'Não foi possível confirmar a situação no Asaas. Atualize a situação antes de tentar novamente.',
  'rate-limited': 'Aguarde alguns minutos antes de tentar novamente.',
}
const denied = error => [401, 403, 404].includes(error?.status)
const amount = value => Number.isSafeInteger(value) ? reais.format(value / 100) : 'Em conciliação'
const labelOf = (labels, value, fallback) => Object.hasOwn(labels, value) ? labels[value] : fallback
const validBilling = data => data?.mode === 'sandbox' && typeof data.canViewStatement === 'boolean' &&
  Array.isArray(data.offers) && Array.isArray(data.orders)
const validStatement = data => data?.mode === 'sandbox' && Array.isArray(data.entries)
const providerAvailable = data => data.providerAvailable === true || !Object.hasOwn(data, 'providerAvailable')

function useBillingResource(url, valid, unavailable, failure, { enabled = true, onUnavailable } = {}) {
  const [data, setData] = useState(null)
  const [busy, setBusy] = useState(true)
  const [error, setError] = useState('')
  const [verified, setVerified] = useState(false)
  const pending = useRef(null)
  const mounted = useRef(false)
  const accepted = useRef(undefined)
  const authorizationVersion = useRef(0)

  function authorize(snapshot) {
    accepted.current = snapshot
    setVerified(snapshot !== undefined)
  }

  function invalidate() {
    authorizationVersion.current++
    authorize(undefined)
  }
  const isCurrent = snapshot => enabled && mounted.current && !pending.current &&
    accepted.current !== undefined && accepted.current === snapshot

  async function request(suffix = '', body) {
    if (pending.current || !mounted.current) return
    const controller = new AbortController()
    const version = authorizationVersion.current
    pending.current = controller
    setBusy(true)
    setError('')
    try {
      const next = await api(url + suffix, {
        ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
        signal: controller.signal,
      })
      if (controller.signal.aborted) return
      if (!valid(next)) {
        invalidate()
        onUnavailable?.()
        setError(failure)
      } else {
        setData(next)
        // A response from before the other resource reported a pause is only for display.
        if (!providerAvailable(next)) {
          invalidate()
          onUnavailable?.()
        } else if (authorizationVersion.current === version) authorize(next)
      }
    } catch (cause) {
      if (controller.signal.aborted) return
      if (denied(cause)) setData(null)
      if (!body && [403, 404].includes(cause?.status)) authorize(null)
      else {
        invalidate()
        onUnavailable?.()
      }
      setError(denied(cause) ? unavailable : labelOf(errors, cause?.data?.code, failure))
    } finally {
      if (pending.current === controller) {
        pending.current = null
        setBusy(false)
      }
    }
  }

  useEffect(() => {
    if (!enabled) {
      setData(null)
      setError('')
      setBusy(true)
      invalidate()
      return
    }
    mounted.current = true
    request()
    return () => {
      mounted.current = false
      accepted.current = undefined
      pending.current?.abort()
      pending.current = null
    }
  }, [enabled])

  return { data, busy, error, verified, request, invalidate, isCurrent }
}

function cancellationLabel(status) {
  if (['creating', 'ready'].includes(status)) return 'Cancelar checkout'
  if (['active', 'overdue', 'suspended'].includes(status)) return 'Cancelar renovação'
  return status === 'cancelling' ? 'Tentar cancelamento' : 'Cancelar pedido'
}

function OrderCard({ order, canManage, onCancel }) {
  const id = useId()
  const link = canManage && order.status === 'ready' && asaasSandboxLink(order.checkoutUrl)
  return <article className="card personal-split-card" aria-labelledby={id}>
    <div>
      <h3 id={id}>{order.label}</h3>
      <p className="small muted">{order.trainerName} · {amount(order.amountCents)} por mês</p>
    </div>
    <p role="status">{order.status === 'ready' && !link
      ? 'Checkout em andamento.'
      : labelOf(orderStatus, order.status, 'Situação em conferência.')}</p>
    {canManage && (link || order.canCancel === true) && <div className="personal-split-actions">
      {link && <a className="btn primary" href={link}>Abrir checkout no Asaas Sandbox</a>}
      {order.canCancel === true && <Button type="button" variant="ghost" onClick={() => onCancel(order)}>
        {cancellationLabel(order.status)}
      </Button>}
    </div>}
  </article>
}

function StatementEntry({ entry }) {
  const id = useId()
  const due = typeof entry.dueDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(entry.dueDate)
    ? Date.parse(entry.dueDate + 'T12:00:00Z') : NaN
  const refund = entry.customerRefundedCents > 0
  const splitRefund = entry.trainerRefundedCents > 0
  const paymentLabel = refund && ['CONFIRMED', 'RECEIVED'].includes(entry.status)
    ? 'Estornada em parte' : labelOf(chargeStatus, entry.status, 'Em conferência')
  const amounts = [
    ['Valor bruto', entry.grossCents],
    ['Taxas do Asaas', entry.feesCents],
    ['Líquido da cobrança', entry.netCents],
    entry.reportedSplitCents == null ? ['Repasse previsto', entry.expectedTrainerCents] : ['Repasse informado', entry.reportedSplitCents],
    ...(refund ? [['Estornado ao aluno', entry.customerRefundedCents]] : []),
    ...(splitRefund ? [['Repasse estornado', entry.trainerRefundedCents]] : []),
    ['Líquido do personal', entry.trainerNetCents],
    ['Líquido da conta emissora', entry.issuerNetCents],
  ]
  return <article className="card personal-split-card" aria-labelledby={id}>
    <div>
      <h3 id={id}>{entry.learnerName}</h3>
      <p className="small muted">{entry.label}{Number.isFinite(due) && <> · Vence em <time dateTime={entry.dueDate}>{date.format(due)}</time></>}</p>
    </div>
    <dl className="personal-split-details">
      <div><dt>Cobrança</dt><dd>{paymentLabel}</dd></div>
      <div><dt>Repasse</dt><dd>{labelOf(splitStatus, entry.splitStatus, 'Aguardando verificação')}</dd></div>
    </dl>
    {entry.issues?.length > 0 && <p className="small muted">
      {entry.issues.includes('subscription-split-mismatch')
        ? 'A regra de repasse dos próximos ciclos precisa de conferência.'
        : 'Há valores aguardando conferência do Asaas.'}
    </p>}
    <dl className="personal-split-details personal-split-amounts">
      {amounts.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{amount(value)}</dd></div>)}
    </dl>
  </article>
}

function PersonalStatement({ resource: { data, busy, error, request } }) {
  const id = useId()
  return <section className="personal-split-list" aria-labelledby={id}>
    <div className="personal-split-section-head">
      <h2 id={id}>Extrato de repasses</h2>
      <Button type="button" disabled={busy} onClick={() => request()}>Atualizar extrato</Button>
    </div>
    {busy && <p className="small muted" role="status">Consultando extrato…</p>}
    {error && <p role="alert">{error}</p>}
    {data?.entries.length === 0 && <p className="muted">Nenhuma cobrança foi conciliada ainda.</p>}
    {data?.entries.map(entry => <StatementEntry key={entry.paymentId} entry={entry} />)}
  </section>
}

export default function PersonalSplit() {
  const { state } = useLocation()
  const back = state?.fromTrainer ? '/trainer' : '/settings/account'
  const billing = useBillingResource(endpoint, validBilling,
    'Esta conta não tem acesso ao pedido ou ao piloto.', 'Não foi possível atualizar as assinaturas de teste.')
  const { data, busy, error, request } = billing
  const canViewStatement = data?.canViewStatement === true
  const statement = useBillingResource(endpoint + '/statement', validStatement,
    'Esta conta não tem acesso ao extrato.', 'Não foi possível atualizar o extrato.',
    { enabled: canViewStatement, onUnavailable: billing.invalidate })
  const readOnly = (data && !providerAvailable(data)) || (canViewStatement && statement.data && !providerAvailable(statement.data))
  const canManage = !!data && !readOnly && !busy && billing.verified &&
    (!canViewStatement || (!statement.busy && statement.verified))
  const needsReview = data && !readOnly && !canManage && !busy && (!canViewStatement || !statement.busy)
  const current = () => canManage && billing.isCurrent(data) &&
    (!canViewStatement || statement.isCurrent(statement.data))
  const offerHeading = useId()
  const orderHeading = useId()
  function cancel(order) {
    if (!current()) return
    const action = cancellationLabel(order.status)
    confirmSheet({
      title: action + '?',
      message: action === 'Cancelar checkout' ? 'A página de pagamento será encerrada no Asaas.'
        : 'O BudBoost vai pedir o cancelamento ao Asaas. As cobranças confirmadas ficam no histórico.',
      confirmText: action,
      danger: true,
      onConfirm: () => current() && request('/cancel', { orderId: order.id }),
    })
  }

  return <div className="narrow">
    <header className="hdr">
      <Link className="iconbtn" to={back} aria-label={back === '/trainer' ? 'Voltar ao painel do personal' : 'Voltar à conta'}><Icon name="chevronLeft" /></Link>
      <h1>Acompanhamento com personal</h1>
    </header>
    <section className="card personal-split-card">
      {readOnly ? <p>{canViewStatement ? 'Você pode consultar os pedidos e repasses registrados.' : 'Você pode consultar os pedidos registrados.'}{' '}
        Compras e cancelamentos estão temporariamente indisponíveis.</p>
        : canManage && data.offers.length > 0 && <p>Use apenas dados de teste no Asaas Sandbox.</p>}
      {needsReview && <p role="status">Atualize os dados para verificar a disponibilidade de compras e cancelamentos.</p>}
      {busy && <p className="small muted" role="status">Consultando assinaturas…</p>}
      {error && <p role="alert">{error}</p>}
      <Button type="button" disabled={busy} onClick={() => request()}>Atualizar assinaturas</Button>
    </section>
    {canManage && data.offers.length > 0 && <section className="personal-split-list" aria-labelledby={offerHeading}>
      <h2 id={offerHeading}>Ofertas de acompanhamento</h2>
      {data.offers.map(offer => <article key={offer.id} className="card personal-split-card">
        <div>
          <h3>{offer.label}</h3>
          <p className="small muted">{offer.trainerName} · {amount(offer.amountCents)} por mês</p>
        </div>
        {offer.canStartCheckout === true && <Button type="button" variant="primary"
          aria-label={'Criar checkout de teste para ' + offer.label + ' com ' + offer.trainerName}
          onClick={() => current() && request('/checkout', { offerId: offer.id })}>Criar checkout de teste</Button>}
      </article>)}
    </section>}
    {data?.orders.length > 0 && <section className="personal-split-list" aria-labelledby={orderHeading}>
      <h2 id={orderHeading}>Meus pedidos</h2>
      {!readOnly && !data.offers.length && <p className="muted">Novas contratações estão indisponíveis para esta conta.</p>}
      {data.orders.map(order => <OrderCard key={order.id} order={order} canManage={canManage} onCancel={cancel} />)}
    </section>}
    {data && !data.offers.length && !data.orders.length && !data.canViewStatement &&
      <p className="muted">Você ainda não tem ofertas ou pedidos de acompanhamento.</p>}
    {canViewStatement && <PersonalStatement resource={statement} />}
  </div>
}
