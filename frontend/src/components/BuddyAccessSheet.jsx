import { useEffect, useRef, useState } from 'react'
import { api } from '../lib/api.js'
import { useUI } from '../store/useUI.js'
import { Button } from './ui.jsx'

const path = '/api/admin/buddy/access'

export function localDateTime(ms) {
  if (ms == null) return ''
  const date = new Date(ms)
  const local = new Date(ms - date.getTimezoneOffset() * 60_000)
  return Number.isFinite(local.getTime()) && local.getUTCFullYear() <= 9999 ? local.toISOString().slice(0, 16) : ''
}

export default function BuddyAccessSheet({ user, close }) {
  const toast = useUI(s => s.toast)
  const busy = useRef(false)
  const [account, setAccount] = useState(null)
  const [plan, setPlan] = useState('none')
  const [balance, setBalance] = useState('')
  const [expiry, setExpiry] = useState('')
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const endpoint = path + '?userId=' + encodeURIComponent(user.id)

  const applyCurrent = current => {
    setAccount(current)
    setPlan(current.plan)
    setBalance(String(current.credits))
    setExpiry(localDateTime(current.expiresAt))
  }

  useEffect(() => {
    const controller = new AbortController()
    setLoading(true)
    api(endpoint, { signal: controller.signal })
      .then(current => { if (!controller.signal.aborted) applyCurrent(current) })
      .catch(() => { if (!controller.signal.aborted) setError('Não foi possível consultar o saldo do Buddy.') })
      .finally(() => { if (!controller.signal.aborted) setLoading(false) })
    return () => controller.abort()
  }, [endpoint])

  const credits = Number(balance)
  const expiresAt = expiry ? new Date(expiry).getTime() : null
  const valid = account && balance.trim() !== '' && Number.isInteger(credits) && credits >= 0 && credits <= 100000 &&
    (expiresAt === null || Number.isFinite(expiresAt))

  const save = async event => {
    event.preventDefault()
    if (!valid || busy.current) return
    busy.current = true
    setLoading(true)
    setError('')
    try {
      await api(path, {
        method: 'POST',
        body: JSON.stringify({
          userId: user.id, plan, credits,
          expiresAt: expiry === localDateTime(account.expiresAt) ? account.expiresAt : expiresAt,
          expectedAccessVersion: account.accessVersion,
        }),
      })
      toast('Acesso ao Buddy atualizado.')
      close()
    } catch (err) {
      if (err.data?.code === 'access-changed') {
        applyCurrent(err.data)
        setError('O plano ou o saldo mudou. Confira os valores atuais antes de salvar.')
      } else if (err.data?.code === 'pending') {
        setError('Há uma resposta em andamento. Aguarde a conclusão antes de alterar o saldo.')
      } else {
        setError('Não foi possível salvar. Reabra o painel para conferir o saldo.')
        setAccount(null)
      }
    } finally {
      busy.current = false
      setLoading(false)
    }
  }

  return <form onSubmit={save}>
    <h3>Acesso ao Buddy de {user.name}</h3>
    {loading && !account && <p role="status">Carregando acesso ao Buddy…</p>}
    {account && <>
      <label className="small">
        Plano
        <select className="field" value={plan} disabled={loading} onChange={event => setPlan(event.target.value)}>
          <option value="none">Sem acesso</option>
          <option value="buddy">Buddy</option>
        </select>
      </label>
      <label className="small">
        Saldo de créditos
        <input className="field" type="number" min="0" max="100000" step="1" required value={balance}
          disabled={loading} onChange={event => setBalance(event.target.value)} />
      </label>
      <p className="adm-hint">Créditos já usados {account.spentCredits}. Salvar define o novo saldo disponível.</p>
      <label className="small">
        Vencimento no horário local
        <input className="field" type="datetime-local" value={expiry} disabled={loading}
          onChange={event => setExpiry(event.target.value)} />
      </label>
      <p className="adm-hint">Deixe a data em branco para acesso sem vencimento.</p>
      <Button type="submit" variant="primary" disabled={!valid || loading}>Salvar acesso</Button>
    </>}
    {error && <p role="alert" className="small">{error}</p>}
  </form>
}
