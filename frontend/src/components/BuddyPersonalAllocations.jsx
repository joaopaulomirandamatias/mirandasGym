import { useEffect, useRef, useState } from 'react'
import { api } from '../lib/api.js'
import { Button } from './ui.jsx'

const errors = {
  'invalid-allocations': 'Confira as cotas e tente salvar novamente.',
  'allocation-below-use': 'A cota precisa cobrir os créditos já usados ou em reserva.',
  'allocation-over-budget': 'As cotas passam do saldo disponível no ciclo.',
  'personal-cycle-required': 'A gestão de cotas fica disponível durante um ciclo Personal com créditos do Buddy.',
  'group-cycle-required': 'A gestão de cotas fica disponível durante um ciclo ativo do grupo de amigos.',
}
const startLimits = people => Object.fromEntries(people.map(row => [row.userId, String(row.limit ?? row.used + row.pending)]))
const date = new Intl.DateTimeFormat('pt-BR', { dateStyle: 'medium', timeStyle: 'short' })
const personal = {
  endpoint: '/api/buddy/personal-credits/allocations', peopleKey: 'students', title: 'Cotas do Buddy por aluno',
  intro: 'Você pode distribuir créditos entre alunos vinculados e redistribuir o que ainda não foi usado. Os créditos sem destino ficam disponíveis para você após salvar as cotas. As cotas valem até o fim do ciclo.',
  shared: 'Neste ciclo, o saldo ainda é compartilhado entre todos os alunos vinculados.',
  changed: 'O saldo ou a lista de alunos mudou. Confira os valores atuais e ajuste as cotas de novo.',
  empty: 'Os alunos elegíveis aparecem aqui quando o vínculo é aceito.', fallbackName: 'aluno vinculado',
}
const friends = {
  endpoint: '/api/buddy/friends/allocations', peopleKey: 'members', title: 'Cotas do Buddy no grupo',
  intro: 'Você pode distribuir os créditos entre os participantes e redistribuir o que ainda não foi usado. Os créditos sem destino ficam disponíveis para você após salvar as cotas. As cotas valem até o fim do ciclo.',
  shared: 'Neste ciclo, o saldo fica compartilhado até você salvar as cotas.',
  changed: 'O saldo ou a lista de participantes mudou. Confira os valores atuais antes de salvar.',
  empty: 'Nenhum participante pode receber cota neste ciclo.', fallbackName: 'participante',
}

function BuddyAllocations({ group = false, onChanged }) {
  const copy = group ? friends : personal
  const { endpoint, peopleKey } = copy
  const [snapshot, setSnapshot] = useState(null)
  const [draft, setDraft] = useState({})
  const [busy, setBusy] = useState(false)
  const [feedback, setFeedback] = useState(null)
  const pending = useRef(null)

  function apply(current) {
    if (!Array.isArray(current?.[peopleKey])) return false
    setSnapshot(current)
    setDraft(startLimits(current[peopleKey]))
    return true
  }

  async function request(allocations) {
    if (pending.current) return
    const controller = new AbortController()
    pending.current = controller
    setBusy(true)
    setFeedback(null)
    try {
      const result = await api(endpoint, allocations ? { method: 'PUT', signal: controller.signal,
        body: JSON.stringify({ revision: snapshot.revision, allocations }) } : { signal: controller.signal })
      if (controller.signal.aborted) return
      if (!apply(result)) throw new Error('Invalid allocation response')
      if (allocations) {
        setFeedback({ status: 'status', text: 'Cotas do Buddy atualizadas.' })
        onChanged?.()
      }
    } catch (err) {
      if (controller.signal.aborted) return
      const code = err?.data?.code
      const latest = err?.data?.current
      if (code === 'allocations-changed' || (['allocation-below-use', 'allocation-over-budget'].includes(code) && latest?.revision !== snapshot?.revision)) {
        apply(latest)
      }
      const lostAccess = [401, 403, 404].includes(err?.status) || code === 'group-cycle-required' || code === 'personal-cycle-required'
      if (lostAccess) {
        setSnapshot(null)
        setDraft({})
      }
      const text = code === 'allocations-changed' ? copy.changed
        : Object.hasOwn(errors, code) ? errors[code] : 'Não foi possível atualizar as cotas.'
      setFeedback({ status: 'alert', text })
    } finally {
      if (pending.current === controller) pending.current = null
      if (!controller.signal.aborted) setBusy(false)
    }
  }

  useEffect(() => {
    void request()
    return () => { pending.current?.abort(); pending.current = null }
  }, [])

  const people = snapshot?.[peopleKey] ?? []
  const allocations = people.map(row => ({ userId: row.userId, limit: Number(draft[row.userId]) }))
  const valid = people.every((row, i) => {
    const { limit } = allocations[i]
    return draft[row.userId] !== '' && Number.isInteger(limit) && limit >= row.used + row.pending && limit <= snapshot.limit
  })

  const Heading = group ? 'h3' : 'h2'
  const expires = group && Number.isFinite(snapshot?.expiresAt) ? new Date(snapshot.expiresAt) : null
  return <section className={group ? undefined : 'card'} aria-label={copy.title}>
    <Heading>{copy.title}</Heading>
    <p className="small">{copy.intro}</p>
    {busy && !snapshot && <p role="status">Consultando cotas…</p>}
    {snapshot && <>
      <p className="small">{snapshot.available} créditos disponíveis no ciclo. {snapshot.ownerAvailable} disponíveis para você.</p>
      {expires && <p className="small">Fim do ciclo em <time dateTime={expires.toISOString()}>{date.format(expires)}</time>.</p>}
      {!snapshot.managed && <p className="small">{copy.shared}</p>}
      {people.length > 0 ? <form onSubmit={event => { event.preventDefault(); if (valid) void request(allocations) }}>
        {people.map(row => <div key={row.userId} style={{ marginBlockEnd: 12 }}>
          <label className="small">Cota de {row.name || copy.fallbackName}
            <input type="number" className="field" min={row.used + row.pending} max={snapshot.limit} step="1" required
              value={draft[row.userId] ?? ''} disabled={busy}
              onChange={event => setDraft(previous => ({ ...previous, [row.userId]: event.target.value }))} />
          </label>
          <p className="small muted">{row.used} usados · {row.pending} reservados</p>
        </div>)}
        <Button variant="primary" type="submit" disabled={busy || !valid}>Salvar cotas</Button>
      </form> : <p className="small">{copy.empty}</p>}
    </>}
    {feedback && <p className="small" role={feedback.status}>{feedback.text}</p>}
    <Button variant="plain" size="sm" type="button" disabled={busy} onClick={() => request()}>Atualizar cotas</Button>
  </section>
}

export default function BuddyPersonalAllocations() {
  return <BuddyAllocations />
}

export function BuddyFriendsAllocations({ onChanged }) {
  return <BuddyAllocations group onChanged={onChanged} />
}
