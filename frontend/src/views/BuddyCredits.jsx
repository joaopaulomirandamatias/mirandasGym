import { useEffect, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { api } from '../lib/api.js'
import { asaasSandboxLink } from '../lib/asaas-checkout.js'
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
  paid: 'Pagamento de teste confirmado. Os créditos estão disponíveis no Buddy.',
  suspended: 'Créditos da recarga suspensos enquanto o Asaas analisa a cobrança.',
  refunded: 'Recarga estornada.',
  cancelled: 'Checkout cancelado.',
  expired: 'Checkout expirado.',
  failed: 'O checkout não foi criado.',
  review: 'O Asaas ainda precisa confirmar o estado da cobrança.',
}
const errors = {
  'billing-unavailable': 'Esta conta não tem acesso às recargas de teste.',
  'billing-checkout-pending': 'Já há um checkout aberto. Atualize a situação antes de tentar de novo.',
  'billing-provider-unavailable': 'O Asaas ainda não confirmou o checkout. Atualize a situação antes de tentar de novo.',
  'rate-limited': 'Aguarde alguns minutos antes de tentar novamente.',
}

export default function BuddyCredits() {
  const [data, setData] = useState(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const pending = useRef(null)

  async function load(packId) {
    if (pending.current) return
    const controller = new AbortController()
    pending.current = controller
    setLoading(true)
    setError('')
    const options = { signal: controller.signal }
    if (packId) Object.assign(options, { method: 'POST', body: JSON.stringify({ packId }) })
    try {
      const result = await api(endpoint, options)
      if (!controller.signal.aborted) setData(result)
    } catch (cause) {
      if (!controller.signal.aborted) setError(errors[cause.data?.code] || 'Não foi possível consultar a recarga.')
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

  const link = asaasSandboxLink(data?.checkout?.url)
  const code = data?.checkout?.status
  const status = Object.hasOwn(statusText, code) ? statusText[code] : null
  return <div className="narrow">
    <header className="hdr">
      <Link className="iconbtn" to="/buddy" aria-label="Voltar ao Buddy"><Icon name="chevronLeft" /></Link>
      <h1>Recargas de teste do Buddy</h1>
    </header>
    <section className="card">
      <p>Use dados de teste no Asaas Sandbox. A recarga é liberada depois da confirmação do pagamento.</p>
      {status && <p role="status">{status}</p>}
      {link && <p><a className="btn primary" href={link}>Abrir checkout no Asaas Sandbox</a></p>}
      {error && <p role="alert">{error}</p>}
      <Button type="button" disabled={loading} onClick={() => load()}>{loading ? 'Consultando…' : 'Atualizar situação'}</Button>
    </section>
    {data?.canStartCheckout && !link && <section className="card">
      <h2>Pacotes de teste</h2>
      {data.packs.map(pack => <div key={pack.id} className="row between" style={{ flexWrap: 'wrap', gap: 8 }}>
        <p>{pack.label} · {number.format(pack.credits)} créditos · {reais.format(pack.amountCents / 100)}</p>
        <Button type="button" variant="primary" disabled={loading} onClick={() => load(pack.id)}>Criar checkout de teste</Button>
      </div>)}
    </section>}
  </div>
}
