import { useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { api } from '../lib/api.js'
import { asaasSandboxLink } from '../lib/asaas-checkout.js'
import { Button } from '../components/ui.jsx'
import Icon from '../components/Icon.jsx'
import BuddyPersonalAllocations from '../components/BuddyPersonalAllocations.jsx'

const endpoint = '/api/billing/personal'
const reais = new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' })
const date = new Intl.DateTimeFormat('pt-BR', { dateStyle: 'medium', timeZone: 'America/Sao_Paulo' })
const errors = {
  'billing-unavailable': 'Esta conta não tem acesso ao teste de cobrança.',
  'billing-checkout-pending': 'Já existe uma cobrança de teste em andamento. Consulte o status antes de abrir outra.',
  'billing-active-subscription': 'Já existe uma assinatura ativa para esta conta.',
  'billing-provider-unavailable': 'O Asaas não confirmou a criação. Consulte o status antes de tentar novamente.',
  'rate-limited': 'Aguarde alguns minutos antes de tentar de novo.',
}

export default function PersonalBilling() {
  const nav = useNavigate()
  const [status, setStatus] = useState(null)
  const [pool, setPool] = useState(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const request = useRef(null)

  async function load(planId) {
    if (request.current) return
    const controller = new AbortController()
    request.current = controller
    setBusy(true)
    setError('')
    try {
      const result = await api(endpoint, planId
        ? { method: 'POST', body: JSON.stringify({ planId }), signal: controller.signal }
        : { signal: controller.signal })
      if (controller.signal.aborted) return
      setStatus(result)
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
      if (!controller.signal.aborted) setError(errors[err.data?.code] || 'Não foi possível consultar a cobrança de teste.')
    } finally {
      if (!controller.signal.aborted) setBusy(false)
      if (request.current === controller) request.current = null
    }
  }

  useEffect(() => {
    load()
    return () => {
      request.current?.abort()
      request.current = null
    }
  }, [])

  const link = asaasSandboxLink(status?.checkout?.url)
  const active = status?.plan?.limit > 0
  return <>
    <div className="hdr">
      <button type="button" className="iconbtn" data-back="/trainer" aria-label="Voltar ao painel do personal"
        onClick={() => nav('/trainer')}><Icon name="chevronLeft" /></button>
      <h1>Assinatura de teste</h1>
    </div>
    <section className="card">
      <p>Use dados de teste no Sandbox do Asaas. O BudBoost confirma a cobrança antes de liberar o pacote.</p>
      {active && <p>{status.plan.limit} vagas válidas até {date.format(status.plan.expiresAt)}.</p>}
      {pool?.unavailable && <p role="status">O saldo do Buddy está temporariamente indisponível.</p>}
      {pool && !pool.unavailable && <p>
        Buddy · {pool.available} de {pool.limit} créditos do ciclo disponíveis.
      </p>}
      {link && <p><a className="btn primary" href={link}>Abrir checkout no Asaas Sandbox</a></p>}
      {status?.checkout?.status === 'creating' && <p role="status">Aguardando a criação da cobrança de teste.</p>}
      {['reconciling', 'review'].includes(status?.checkout?.status) &&
        <p role="status">Aguarde a confirmação ou o encerramento do checkout anterior no Sandbox.</p>}
      {status?.checkout?.status === 'paid' && !active && <p>Nenhum ciclo pago está em vigor agora.</p>}
      {!status?.canStartCheckout && status?.checkout?.status === 'paid' && !active && <p>Já existe uma assinatura associada a esta conta.</p>}
      {error && <p role="alert">{error}</p>}
      <Button disabled={busy} onClick={() => load()}>{busy ? 'Consultando…' : 'Atualizar situação'}</Button>
    </section>
    {active && status.plan.buddyCredits > 0 && <BuddyPersonalAllocations key={status.plan.startsAt} />}
    {status?.canStartCheckout && !link && status.checkout?.status !== 'creating' && <section className="card">
      <h2>Pacotes disponíveis</h2>
      {status.plans.map(plan => <div key={plan.id} className="row">
        <p>{plan.label} · {plan.seats} vagas · {plan.buddyCredits ? `${plan.buddyCredits} créditos do Buddy · ` : ''}{reais.format(plan.amountCents / 100)} por mês</p>
        <Button variant="primary" disabled={busy} onClick={() => load(plan.id)}>Criar checkout de teste</Button>
      </div>)}
    </section>}
  </>
}
