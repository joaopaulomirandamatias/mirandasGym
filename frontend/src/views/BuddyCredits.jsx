import { useEffect, useRef, useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { api } from '../lib/api.js'
import { asaasSandboxLink } from '../lib/asaas-checkout.js'
import { fundingLabels, isFundingSource } from '../lib/buddy-funding.js'
import { Button } from '../components/ui.jsx'
import Icon from '../components/Icon.jsx'

const endpoint = '/api/billing/buddy/topups'
const reais = new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' })
const number = new Intl.NumberFormat('pt-BR')
const statusText = {
  creating: 'Checkout de teste em criação.',
  ready: 'Checkout pronto para pagamento de teste.',
  pending: 'O Asaas ainda está confirmando o pagamento.',
  reconciling: 'Aguardando a confirmação ou o encerramento do checkout anterior.',
  paid: 'Pagamento de teste confirmado pelo Asaas.',
  suspended: 'Créditos da recarga suspensos enquanto o Asaas analisa a cobrança.',
  refunded: 'Recarga estornada.',
  cancelled: 'Checkout cancelado.',
  expired: 'Checkout expirado.',
  failed: 'O checkout não foi criado.',
  review: 'O Asaas ainda precisa confirmar o estado da cobrança.',
}
const errors = {
  'billing-unavailable': 'Esta conta não tem acesso às recargas de teste.',
  'billing-target-unavailable': 'Este saldo não está disponível para recarga. Atualize a situação.',
  'billing-target-changed': 'O destino da recarga mudou. Atualize a situação antes de escolher o pacote.',
  'billing-target-invalid': 'Escolha um saldo disponível antes de tentar novamente.',
  'billing-pack-invalid': 'Este pacote não está mais disponível para o saldo escolhido. Atualize a situação.',
  'billing-checkout-pending': 'Já há um checkout aberto. Atualize a situação antes de tentar de novo.',
  'billing-provider-unavailable': 'O Asaas ainda não confirmou o checkout. Atualize a situação antes de tentar de novo.',
  'rate-limited': 'Aguarde alguns minutos antes de tentar novamente.',
}

function availableDestinations(data) {
  if (!data) return []
  if (Array.isArray(data.destinations)) return data.destinations.filter(item => isFundingSource(item?.source) &&
    Array.isArray(item.packs) && (item.source === 'individual' || (typeof item.targetKey === 'string' && item.targetKey.length > 0)))
  return [{ source: 'individual', packs: data.packs }]
}

export default function BuddyCredits() {
  const [search, setSearch] = useSearchParams()
  const [data, setData] = useState(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const pending = useRef(null)
  const readOnly = data && Object.hasOwn(data, 'providerAvailable') && data.providerAvailable !== true
  const canStartCheckout = !readOnly && data?.canStartCheckout === true

  async function load(body) {
    if (pending.current || (body && (!canStartCheckout || error))) return
    const controller = new AbortController()
    pending.current = controller
    setLoading(true)
    setError('')
    const options = { signal: controller.signal, cache: 'no-store' }
    if (body) Object.assign(options, { method: 'POST', body: JSON.stringify(body) })
    try {
      const result = await api(endpoint, options)
      if (result?.mode !== 'sandbox' || !Array.isArray(result.packs)) throw new Error('Invalid Sandbox response')
      if (controller.signal.aborted) return
      if (body && (result.checkout?.source ?? 'individual') !== (body.source ?? 'individual')) {
        setData(null)
        setError('O checkout recebido está vinculado a outro saldo. Atualize a situação antes de pagar.')
        return
      }
      setData(result)
    } catch (cause) {
      if (!controller.signal.aborted) {
        const code = cause?.data?.code
        if ([401, 403, 404].includes(cause?.status) ||
          ['billing-unavailable', 'billing-target-unavailable', 'billing-target-changed', 'billing-target-invalid', 'billing-pack-invalid'].includes(code)) setData(null)
        setError(Object.hasOwn(errors, code) ? errors[code] : 'Não foi possível consultar a recarga.')
      }
    } finally {
      if (pending.current === controller) {
        pending.current = null
        setLoading(false)
      }
    }
  }

  useEffect(() => {
    load()
    return () => { pending.current?.abort(); pending.current = null }
  }, [])

  const destinations = readOnly ? [] : availableDestinations(data)
  const intent = search.get('saldo')
  const destination = intent ? destinations.find(item => item.source === intent)
    : destinations.length === 1 ? destinations[0] : undefined
  const checkout = data?.checkout
  const checkoutSource = checkout && (checkout.source === undefined ? 'individual' : checkout.source)
  const checkoutLabel = isFundingSource(checkoutSource) ? fundingLabels[checkoutSource] : null
  const checkoutDestination = destinations.find(item => item.source === checkoutSource)
  const packId = typeof checkout?.packId === 'string' && /^[a-z0-9-]{1,36}$/.test(checkout.packId) ? checkout.packId : null
  const storedPackLabel = typeof checkout?.packLabel === 'string' ? checkout.packLabel.trim() : ''
  const checkoutPack = storedPackLabel || checkoutDestination?.packs.find(pack => pack.id === packId)?.label
  const code = checkout?.status
  const paymentLink = code === 'ready' && checkoutDestination && asaasSandboxLink(checkout.url)
  const status = code === 'ready' && !paymentLink ? 'Checkout anterior em andamento.'
    : Object.hasOwn(statusText, code) ? statusText[code] : null
  const readyLink = !loading && !error && paymentLink
  const otherCheckout = readyLink && intent && checkoutSource !== intent
  const link = !otherCheckout && readyLink
  const targetReview = data?.targetReview
  const returnSource = checkoutLabel ? checkoutSource : destination?.source
  const start = packId => load(destination.source === 'individual' ? { packId }
    : { packId, source: destination.source, targetKey: destination.targetKey })
  return <div className="narrow">
    <header className="hdr">
      <Link className="iconbtn" to="/buddy" state={returnSource ? { fundingSource: returnSource } : null}
        aria-label="Voltar ao Buddy"><Icon name="chevronLeft" /></Link>
      <h1>Recargas de teste do Buddy</h1>
    </header>
    <section className="card billing-order-card">
      {(canStartCheckout || link) && <p>Use dados de teste no Asaas Sandbox. A recarga é liberada depois da confirmação do pagamento.</p>}
      {readOnly && <p>Você pode consultar as recargas registradas. Novas compras estão temporariamente indisponíveis.</p>}
      {checkoutLabel && <p>Destino da recarga <strong>{checkoutLabel}</strong></p>}
      {checkoutLabel && checkoutPack && <p>Pacote <strong>{checkoutPack}</strong></p>}
      {status && <p role="status">{status}</p>}
      {otherCheckout && <p role="status">Já há um checkout para outro saldo.</p>}
      {otherCheckout && <Button type="button" variant="tinted" onClick={() => setSearch({ saldo: checkoutSource }, { replace: true })}>
        Ver checkout de {checkoutLabel}
      </Button>}
      {code === 'paid' && checkoutLabel && checkoutSource !== 'individual' && <p className="small muted">
        Se este destino estiver sem ciclo ativo, o saldo avulso fica guardado até um novo ciclo elegível.
      </p>}
      {link && <p><a className="btn primary" href={link}>Abrir checkout no Asaas Sandbox</a></p>}
      {error && <p role="alert">{error}</p>}
      <Button type="button" disabled={loading} onClick={() => load()}>{loading ? 'Consultando…' : 'Atualizar situação'}</Button>
    </section>
    {targetReview?.total > 0 && <section className="card" aria-labelledby="buddy-topup-review">
      <h2 id="buddy-topup-review">Recargas em conferência</h2>
      <div role="status">
        <p>{targetReview.total === 1 ? '1 pagamento de teste confirmado pelo Asaas.'
          : `${number.format(targetReview.total)} pagamentos de teste confirmados pelo Asaas.`}{' '}
          {readOnly ? 'A conferência do destino original está pendente.' : 'O BudBoost está conferindo o destino original.'}{' '}
          Os créditos ainda não foram liberados.</p>
        <ul>
          {['group', 'trainer'].filter(source => targetReview[source] > 0).map(source =>
            <li key={source}>{fundingLabels[source]} · {number.format(targetReview[source])}</li>)}
        </ul>
      </div>
    </section>}
    {canStartCheckout && !link && <section className="card">
      <h2>Pacotes de teste</h2>
      {destinations.length > 0 && <label className="intg-field">
        <span className="intg-label">Saldo para recarregar</span>
        <select className="field" value={destination?.source || ''} disabled={loading}
          onChange={event => setSearch(event.target.value ? { saldo: event.target.value } : {}, { replace: true })}>
          <option value="" disabled>Escolha o destino</option>
          {destinations.map(item => <option key={item.source} value={item.source}>{fundingLabels[item.source]}</option>)}
        </select>
      </label>}
      {intent && !destination && <p role="status">O saldo escolhido está indisponível para recargas de teste.</p>}
      {!intent && destinations.length === 0 && <p role="status">Nenhum saldo pode receber recargas nesta conta.</p>}
      {destination?.packs.map(pack => <div key={pack.id} className="row between" style={{ flexWrap: 'wrap', gap: 8 }}>
        <p>{pack.label} · {number.format(pack.credits)} créditos · {reais.format(pack.amountCents / 100)}</p>
        <Button type="button" variant="primary" disabled={loading || !!error} onClick={() => start(pack.id)}>Criar checkout de teste</Button>
      </div>)}
    </section>}
  </div>
}
