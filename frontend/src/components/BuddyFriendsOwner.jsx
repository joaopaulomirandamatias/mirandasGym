import { useEffect, useRef, useState } from 'react'
import { api } from '../lib/api.js'
import { confirmSheet } from '../sheets.jsx'
import { BuddyFriendsAllocations } from './BuddyPersonalAllocations.jsx'
import { Button } from './ui.jsx'

const endpoint = '/api/buddy/friends'
const date = new Intl.DateTimeFormat('pt-BR', { dateStyle: 'medium', timeStyle: 'short' })

export default function BuddyFriendsOwner({ onChanged }) {
  const [group, setGroup] = useState(null)
  const [loaded, setLoaded] = useState(false)
  const [busy, setBusy] = useState(false)
  const [feedback, setFeedback] = useState(null)
  const [showAllocations, setShowAllocations] = useState(false)
  const pending = useRef(null)

  async function request(memberId) {
    if (pending.current) return
    const controller = new AbortController()
    pending.current = controller
    setBusy(true)
    setFeedback(null)
    try {
      const result = await api(memberId ? `${endpoint}/members` : endpoint, memberId
        ? { method: 'DELETE', signal: controller.signal, body: JSON.stringify({ memberId, revision: group.revision }) }
        : { signal: controller.signal })
      if (controller.signal.aborted) return
      setLoaded(true)
      setGroup(result.group)
      if (memberId) {
        setFeedback({ role: 'status', text: 'Participação removida.' })
        onChanged()
      }
    } catch (err) {
      if (controller.signal.aborted) return
      if (err.data?.code === 'group-changed' || err.data?.code === 'group-not-found') setGroup(err.data.group)
      setFeedback({ role: 'alert', text: err.data?.code === 'group-changed' ? 'O grupo mudou. Confira quem está na lista antes de remover.'
        : 'Não foi possível atualizar o grupo.' })
    } finally {
      if (pending.current === controller) pending.current = null
      if (!controller.signal.aborted) setBusy(false)
    }
  }

  useEffect(() => () => { pending.current?.abort(); pending.current = null }, [])

  function confirmRemoval(member) {
    confirmSheet({
      title: `Remover ${member.name || 'esta conta'} do grupo?`,
      message: 'A pessoa perde acesso ao saldo do grupo. Os créditos já usados e o histórico dela permanecem registrados.',
      confirmText: 'Remover do grupo', cancelText: 'Cancelar',
      onConfirm: () => request(member.userId)
    })
  }

  const monthlyCredits = Number.isSafeInteger(group?.monthlyCredits) ? group.monthlyCredits : group?.available

  return <section className="card" aria-label="Grupo de amigos que você administra">
    <h2>Meu grupo de amigos</h2>
    <p className="small">Acompanhe o saldo do ciclo e remova participantes. Durante o piloto, peça ao administrador do BudBoost para incluir novas contas, iniciar outro ciclo ou encerrar o grupo.</p>
    {loaded && !group && <p className="small">O grupo está sem ciclo ativo.</p>}
    {group && <>
      <p className="small">{monthlyCredits} de {group.limit} créditos da franquia do ciclo, disponíveis até {date.format(group.expiresAt)}.</p>
      {Number.isSafeInteger(group.extraCredits) && group.extraCredits >= 0 && <p className="small">
        Saldo avulso de recarga de {group.extraCredits} {group.extraCredits === 1 ? 'crédito' : 'créditos'}. O saldo fica guardado entre ciclos elegíveis.
      </p>}
      <ul>{group.members.map(member => <li key={member.userId} className="row between" style={{ flexWrap: 'wrap', gap: 8 }}>
        <span>{member.name || 'Participante'}</span>
        <Button variant="danger" type="button" size="sm" disabled={busy} onClick={() => confirmRemoval(member)}
          aria-label={`Remover ${member.name || 'participante'}`}>Remover</Button>
      </li>)}</ul>
      {!group.members.length && <p className="small">Nenhuma conta usa o saldo agora.</p>}
    </>}
    {feedback && <p className="small" role={feedback.role}>{feedback.text}</p>}
    <div className="row" style={{ flexWrap: 'wrap', gap: 8 }}>
      <Button type="button" size="sm" disabled={busy} onClick={() => request()}>{busy ? 'Consultando…' : loaded ? 'Atualizar grupo' : 'Ver participantes e saldo'}</Button>
      {(!loaded || group) && <Button type="button" size="sm" aria-expanded={showAllocations} onClick={() => setShowAllocations(open => !open)}>
        {showAllocations ? 'Fechar cotas de créditos' : 'Gerenciar cotas de créditos'}
      </Button>}
    </div>
    {showAllocations && (!loaded || group) && <BuddyFriendsAllocations key={group?.revision} onChanged={onChanged} />}
  </section>
}
