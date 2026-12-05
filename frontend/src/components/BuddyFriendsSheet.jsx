import { useEffect, useRef, useState } from 'react'
import { api } from '../lib/api.js'
import { confirmSheet } from '../sheets.jsx'
import { localDateTime } from './BuddyAccessSheet.jsx'
import { Button } from './ui.jsx'

const path = '/api/admin/buddy/friends'
const errors = {
  'group-changed': 'O grupo mudou. Confira os dados atuais antes de salvar outra vez.',
  'group-member-assigned': 'Uma conta selecionada já participa de outro grupo ativo.',
  'group-below-use': 'O limite precisa cobrir os créditos usados ou reservados.',
  'group-not-found': 'O ciclo já terminou.',
  'group-topups-active': 'O grupo tem saldo de recarga ou um checkout em andamento. O encerramento fica suspenso enquanto essa condição persistir.',
  'invalid-group': 'Confira as contas ativas, o limite e a data de vencimento.',
}

export default function BuddyFriendsSheet({ owner, users }) {
  const [group, setGroup] = useState(null)
  const [loaded, setLoaded] = useState(false)
  const [balance, setBalance] = useState('')
  const [expiry, setExpiry] = useState('')
  const [members, setMembers] = useState([])
  const [search, setSearch] = useState('')
  const [busy, setBusy] = useState(false)
  const [feedback, setFeedback] = useState(null)
  const request = useRef(null)

  function apply(current) {
    setLoaded(true)
    setGroup(current)
    setBalance(current?.status === 'active' ? String(current.limit) : '')
    setExpiry(current?.status === 'active' ? localDateTime(current.expiresAt) : '')
    setMembers(current?.status === 'active' ? current.memberIds : owner.disabled ? [] : [owner.id])
  }

  async function sync(body) {
    if (request.current) return
    const controller = new AbortController()
    request.current = controller
    setBusy(true)
    setFeedback(null)
    try {
      const result = await api(body ? path : `${path}?ownerId=${encodeURIComponent(owner.id)}`, body
        ? { method: 'PUT', signal: controller.signal, body: JSON.stringify(body) } : { signal: controller.signal })
      if (controller.signal.aborted) return
      apply(result.group)
      if (body) setFeedback({ role: 'status', text: body.action === 'close' ? 'Ciclo encerrado.' : 'Grupo atualizado.' })
    } catch (err) {
      if (controller.signal.aborted) return
      if (err.data?.code === 'group-changed') apply(err.data.group)
      setFeedback({ role: 'alert', text: errors[err.data?.code] || 'Não foi possível consultar ou atualizar o grupo.' })
    } finally {
      if (request.current === controller) request.current = null
      if (!controller.signal.aborted) setBusy(false)
    }
  }

  useEffect(() => {
    void sync()
    return () => { request.current?.abort(); request.current = null }
  }, [owner.id])

  const active = group?.status === 'active'
  const byId = new Map(users.map(user => [user.id, user]))
  const term = search.trim().toLocaleLowerCase('pt-BR')
  const matches = term && users.filter(user => !user.disabled && !members.includes(user.id) &&
    user.name?.toLocaleLowerCase('pt-BR').includes(term)).slice(0, 20)
  const limit = Number(balance)
  const expiresAt = expiry === localDateTime(group?.expiresAt) ? group?.expiresAt : new Date(expiry).getTime()
  const valid = !owner.disabled && balance.trim() !== '' && Number.isInteger(limit) && limit >= 0 && limit <= 100000 &&
    Number.isFinite(expiresAt) && expiresAt > Date.now() && (active || members.length > 0)

  function closeCycle() {
    confirmSheet({
      title: 'Encerrar este ciclo do grupo de amigos?',
      message: 'Os participantes perdem acesso aos créditos do ciclo. As conversas individuais e os débitos registrados permanecem nas respectivas contas.',
      confirmText: 'Encerrar ciclo', cancelText: 'Cancelar', danger: true,
      onConfirm: () => sync({ ownerId: owner.id, action: 'close', revision: group.revision })
    })
  }

  return <>
    <h3>Grupo de amigos de {owner.name}</h3>
    <p className="small">Você pode incluir contas e encerrar o ciclo. A pessoa responsável pode acompanhar o saldo, distribuir cotas e remover participantes.</p>
    {busy && !loaded && <p role="status">Consultando grupo…</p>}
    {loaded && <>
      {active && <p className="small">{group.available} de {group.limit} créditos disponíveis na franquia do ciclo · {group.used} usados</p>}
      {group?.status === 'expired' && <p className="small">O ciclo anterior venceu. Salvar cria um ciclo com um novo saldo.</p>}
      {owner.disabled ? <p className="small">A conta responsável precisa estar ativa para iniciar ou atualizar um ciclo.</p>
        : <form onSubmit={event => {
          event.preventDefault()
          if (valid) void sync({ ownerId: owner.id, action: active ? 'update' : 'start', revision: group?.revision || null,
            memberIds: members, limit, expiresAt })
        }}>
          <label className="small">Limite de créditos do ciclo
            <input className="field" type="number" min="0" max="100000" step="1" required value={balance}
              disabled={busy} onChange={event => setBalance(event.target.value)} />
          </label>
          <label className="small">Vencimento no horário local
            <input className="field" type="datetime-local" required value={expiry} disabled={busy}
              onChange={event => setExpiry(event.target.value)} />
          </label>
          <h4>Participantes</h4>
          <ul>{members.map(id => <li key={id} className="row between" style={{ flexWrap: 'wrap', gap: 8 }}>
            <span>{byId.get(id)?.name || 'Conta indisponível'}</span>
            <Button type="button" size="sm" disabled={busy} aria-label={`Remover ${byId.get(id)?.name || 'participante'}`}
              onClick={() => setMembers(previous => previous.filter(uid => uid !== id))}>Remover</Button>
          </li>)}</ul>
          <label className="small">Buscar uma conta pelo nome
            <input type="search" className="field" value={search} disabled={busy || members.length >= 50}
              onChange={event => setSearch(event.target.value)} />
          </label>
          {Array.isArray(matches) && (matches.length ? <ul>{matches.map(user => <li key={user.id}>
            <Button type="button" size="sm" disabled={busy || members.length >= 50} onClick={() => setMembers(previous => [...previous, user.id])}>
              Adicionar {user.name}
            </Button>
          </li>)}</ul> : <p className="small">Nenhuma conta ativa encontrada.</p>)}
          <Button variant="primary" type="submit" disabled={!valid || busy}>{active ? 'Salvar alterações' : 'Iniciar ciclo'}</Button>
        </form>}
      {group && group.status !== 'closed' && <Button variant="danger" type="button" disabled={busy} onClick={closeCycle}>Encerrar ciclo</Button>}
    </>}
    {!loaded && !busy && <Button type="button" onClick={() => sync()}>Consultar novamente</Button>}
    {feedback && <p className="small" role={feedback.role}>{feedback.text}</p>}
  </>
}
