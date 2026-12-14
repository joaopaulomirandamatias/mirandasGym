import { useEffect, useRef, useState } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import { api } from '../lib/api.js'
import { asaasSandboxLink } from '../lib/asaas-checkout.js'
import { confirmSheet } from '../sheets.jsx'
import { Button } from '../components/ui.jsx'
import Icon from '../components/Icon.jsx'
import BuddyPersonalAllocations from '../components/BuddyPersonalAllocations.jsx'

const endpoint = '/api/billing/personal'
const checkoutCancelPath = '/checkout/cancel'
const reais = new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' })
const date = new Intl.DateTimeFormat('pt-BR', { dateStyle: 'medium', timeZone: 'America/Sao_Paulo' })
const errors = {
  'billing-unavailable': 'Esta conta não tem acesso ao teste de cobrança.',
  'billing-checkout-pending': 'Já existe uma cobrança de teste em andamento. Consulte o status antes de abrir outra.',
  'billing-active-subscription': 'Já existe uma assinatura ativa para esta conta.',
  'billing-provider-unavailable': 'O Asaas não confirmou a criação. Consulte o status antes de tentar novamente.',
  'billing-checkout-completed': 'O Asaas informou que este checkout foi pago. Consulte a confirmação do ciclo.',
  'billing-order-invalid': 'Consulte a situação do pedido antes de cancelar.',
  'billing-order-unavailable': 'O pedido foi alterado ou está indisponível. Atualize a situação.',
  'rate-limited': 'Aguarde alguns minutos antes de tentar de novo.',
}
const providerAvailable = status => status.providerAvailable === true || !Object.hasOwn(status, 'providerAvailable')

export default function PersonalBilling() {
  const nav = useNavigate()
  const { state: entry } = useLocation()
  const [status, setStatus] = useState(null)
  const [pool, setPool] = useState(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [checkoutNeedsRefresh, setCheckoutNeedsRefresh] = useState(false)
  const [billingNeedsRefresh, setBillingNeedsRefresh] = useState(false)
  const request = useRef(null)
  const mounted = useRef(false)
  const changeSnapshot = useRef(null)

  async function load(path = '', body) {
    if (!mounted.current || request.current || (body && (!status || changeSnapshot.current !== status))) return
    const controller = new AbortController()
    request.current = controller
    setBusy(true)
    setError('')
    const cancellingCheckout = path === checkoutCancelPath
    if (cancellingCheckout) setCheckoutNeedsRefresh(true)
    try {
      const options = body ? { method: 'POST', body: JSON.stringify(body) } : {}
      let recovering = false
      const result = await api(endpoint + path, { ...options, signal: controller.signal }).catch(err => {
        if (controller.signal.aborted || !cancellingCheckout || ![409, 503].includes(err.status)) throw err
        recovering = true
        setError(err.data?.code === 'billing-checkout-completed' ? errors['billing-checkout-completed'] :
          'O Asaas ainda não confirmou o cancelamento do checkout.')
        return api(endpoint, { signal: controller.signal })
      })
      if (controller.signal.aborted) return
      if (result?.mode !== 'sandbox' || !Array.isArray(result.plans) || !Number.isSafeInteger(result.plan?.limit)) {
        throw new Error('Invalid Personal billing snapshot')
      }
      changeSnapshot.current = providerAvailable(result) ? result : null
      setBillingNeedsRefresh(false)
      setStatus(result)
      // A refresh made just after an uncertain cancel can still show the old, payable checkout.
      setCheckoutNeedsRefresh(recovering && result.checkout?.orderId === body?.orderId && result.checkout?.status === 'ready')
      setPool(null)
      if (result.plan?.buddyCredits) {
        try {
          const balance = await api('/api/buddy/personal-credits', { signal: controller.signal })
          if (!controller.signal.aborted) setPool(balance.credits)
        } catch {
          if (!controller.signal.aborted) setPool({ unavailable: true })
        }
      }
    } catch (err) {
      if (controller.signal.aborted) return
      const code = err.data?.code
      if ([401, 403, 404].includes(err.status)) {
        changeSnapshot.current = null
        setStatus(null)
        setPool(null)
      } else if (!err.status || err.status === 503 || code === 'billing-provider-unavailable') {
        changeSnapshot.current = null
        setBillingNeedsRefresh(true)
      }
      if (path === '/cancel' && code === 'billing-provider-unavailable') {
        setError('O Asaas ainda não confirmou o cancelamento. Atualize a situação antes de tentar de novo.')
      } else if (cancellingCheckout && (!err.status || err.status >= 500)) {
        setError('Não foi possível confirmar o cancelamento do checkout. Atualize a situação antes de tentar de novo.')
      } else {
        setError(Object.hasOwn(errors, code) ? errors[code] : 'Não foi possível consultar a cobrança de teste.')
      }
    } finally {
      if (!controller.signal.aborted) setBusy(false)
      if (request.current === controller) request.current = null
    }
  }

  useEffect(() => {
    mounted.current = true
    load()
    return () => {
      mounted.current = false
      changeSnapshot.current = null
      request.current?.abort()
      request.current = null
    }
  }, [])

  function confirmCancellation(orderId) {
    if (!status || changeSnapshot.current !== status) return
    confirmSheet({
      title: 'Cancelar a renovação?',
      message: 'O Asaas encerra as cobranças futuras e cancela as pendentes ou vencidas. Um ciclo já pago continua válido até o vencimento.',
      confirmText: 'Cancelar renovação',
      danger: true,
      onConfirm: () => load('/cancel', { orderId }),
    })
  }

  function confirmCheckoutCancellation(orderId) {
    if (!status || changeSnapshot.current !== status || checkoutNeedsRefresh) return
    confirmSheet({
      title: 'Cancelar este checkout?',
      message: 'Esta tentativa de pagamento será encerrada no Asaas. Se já houve pagamento, o BudBoost vai atualizar a situação do pedido.',
      confirmText: 'Cancelar checkout',
      danger: true,
      onConfirm: () => load(checkoutCancelPath, { orderId }),
    })
  }

  const checkout = status?.checkout
  const readOnly = status && !providerAvailable(status)
  const canManage = !!status && !readOnly && !billingNeedsRefresh
  const link = canManage && !busy && !checkoutNeedsRefresh && checkout?.status === 'ready' && asaasSandboxLink(checkout.url)
  const active = status?.plan?.limit > 0
  const renewal = status?.renewal
  const backTo = entry?.fromAccount ? '/settings/account' : '/trainer'
  return <>
    <div className="hdr">
      <button type="button" className="iconbtn" data-back={backTo} aria-label={entry?.fromAccount ? 'Voltar à conta' : 'Voltar ao painel do personal'}
        onClick={() => nav(backTo)}><Icon name="chevronLeft" /></button>
      <h1>Assinatura de teste</h1>
    </div>
    <section className="card billing-order-card">
      {canManage && (status.canStartCheckout || link) && <p>Use dados de teste no Sandbox do Asaas. O BudBoost confirma a cobrança antes de liberar o pacote.</p>}
      {readOnly && <p>Você pode consultar esta assinatura. As vagas dos ciclos pagos confirmados continuam válidas até o vencimento. Compras e cancelamentos estão temporariamente indisponíveis.</p>}
      {active && <p>{status.plan.limit} vagas válidas até {date.format(status.plan.expiresAt)}.</p>}
      {pool?.unavailable && <p role="status">O saldo do Buddy está temporariamente indisponível.</p>}
      {pool && !pool.unavailable && <p>
        Buddy · {pool.available} de {pool.limit} créditos do ciclo disponíveis.
      </p>}
      {link && <p><a className="btn primary" href={link}>Abrir checkout no Asaas Sandbox</a></p>}
      {checkout?.status === 'creating' && <p role="status">Aguardando a criação da cobrança de teste.</p>}
      {['reconciling', 'review'].includes(checkout?.status) &&
        <p role="status">Aguarde a confirmação ou o encerramento do checkout anterior no Sandbox.</p>}
      {checkout?.status === 'cancelling' && <p role="status">Cancelamento do checkout aguardando a confirmação do Asaas.</p>}
      {checkout?.status === 'cancelled' && <p role="status">Checkout cancelado.</p>}
      {checkout?.status === 'paid' && !active && <p>Nenhum ciclo pago está em vigor agora.</p>}
      {!status?.canStartCheckout && checkout?.status === 'paid' && !active && <p>Já existe uma assinatura associada a esta conta.</p>}
      {renewal?.status === 'inactive' && <p role="status">Renovação inativa no Asaas.</p>}
      {renewal?.status === 'cancelling' && <p role="status">Cancelamento aguardando a confirmação do Asaas.</p>}
      {renewal?.status === 'cancelled' && <p role="status">Renovação cancelada.</p>}
      {error && <p role="alert">{error}</p>}
      <div className="row">
        <Button disabled={busy} onClick={() => load()}>{busy ? 'Consultando…' : 'Atualizar situação'}</Button>
        {canManage && checkout?.canCancel === true && typeof checkout.orderId === 'string' && <Button type="button" variant="ghost"
          disabled={busy || checkoutNeedsRefresh} onClick={() => confirmCheckoutCancellation(checkout.orderId)}>
          {checkout.status === 'cancelling' ? 'Tentar cancelar checkout novamente' : 'Cancelar checkout'}
        </Button>}
        {canManage && renewal?.canCancel === true && typeof renewal.orderId === 'string' && <Button type="button" variant="ghost"
          disabled={busy} onClick={() => confirmCancellation(renewal.orderId)}>
          {renewal.status === 'cancelling' ? 'Tentar cancelar novamente' : 'Cancelar renovação'}
        </Button>}
      </div>
    </section>
    {active && status.plan.buddyCredits > 0 && <BuddyPersonalAllocations key={status.plan.startsAt} />}
    {canManage && status.canStartCheckout && !checkoutNeedsRefresh && !link && checkout?.status !== 'creating' && <section className="card">
      <h2>Pacotes disponíveis</h2>
      {status.plans.map(plan => <div key={plan.id} className="row">
        <p>{plan.label} · {plan.seats} vagas · {plan.buddyCredits ? `${plan.buddyCredits} créditos do Buddy · ` : ''}{reais.format(plan.amountCents / 100)} por mês</p>
        <Button variant="primary" disabled={busy} onClick={() => load('', { planId: plan.id })}>Criar checkout de teste</Button>
      </div>)}
    </section>}
  </>
}
