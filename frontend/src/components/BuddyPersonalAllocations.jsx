import { useEffect, useRef, useState } from 'react'
import { api } from '../lib/api.js'
import { Button } from './ui.jsx'

const endpoint = '/api/buddy/personal-credits/allocations'
const errors = {
  'allocations-changed': 'O saldo ou a lista de alunos mudou. Confira os valores atuais e ajuste as cotas de novo.',
  'allocation-below-use': 'A cota precisa cobrir os créditos já usados ou em reserva.',
  'allocation-over-budget': 'As cotas passam do saldo disponível no ciclo.',
  'personal-cycle-required': 'A gestão de cotas fica disponível durante um ciclo Personal com créditos do Buddy.',
}
const startLimits = students => Object.fromEntries(students.map(row => [row.userId, String(row.limit ?? row.used + row.pending)]))

export default function BuddyPersonalAllocations() {
  const [snapshot, setSnapshot] = useState(null)
  const [draft, setDraft] = useState({})
  const [busy, setBusy] = useState(false)
  const [feedback, setFeedback] = useState(null)
  const pending = useRef(null)

  function apply(current) {
    setSnapshot(current)
    setDraft(startLimits(current.students))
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
      apply(result)
      if (allocations) setFeedback({ status: 'status', text: 'Cotas do Buddy atualizadas.' })
    } catch (err) {
      if (controller.signal.aborted) return
      if (err.data?.code === 'allocations-changed' && err.data.current) apply(err.data.current)
      setFeedback({ status: 'alert', text: errors[err.data?.code] || 'Não foi possível atualizar as cotas.' })
    } finally {
      if (pending.current === controller) pending.current = null
      if (!controller.signal.aborted) setBusy(false)
    }
  }

  useEffect(() => {
    void request()
    return () => { pending.current?.abort(); pending.current = null }
  }, [])

  const allocations = snapshot?.students.map(row => ({ userId: row.userId, limit: Number(draft[row.userId]) })) || []
  const valid = snapshot?.students.every((row, i) => {
    const { limit } = allocations[i]
    return draft[row.userId] !== '' && Number.isInteger(limit) && limit >= row.used + row.pending && limit <= snapshot.limit
  })

  return <section className="card" aria-label="Cotas do Buddy por aluno">
    <h2>Cotas do Buddy por aluno</h2>
    <p className="small">Você pode distribuir créditos entre alunos vinculados e redistribuir o que ainda não foi usado. Os créditos sem destino ficam disponíveis para você após salvar as cotas. As cotas valem até o fim do ciclo.</p>
    {busy && !snapshot && <p role="status">Consultando cotas…</p>}
    {snapshot && <>
      <p className="small">{snapshot.available} créditos disponíveis no ciclo. {snapshot.ownerAvailable} disponíveis para você.</p>
      {!snapshot.managed && <p className="small">Neste ciclo, o saldo ainda é compartilhado entre todos os alunos vinculados.</p>}
      {snapshot.students.length > 0 ? <form onSubmit={event => { event.preventDefault(); if (valid) void request(allocations) }}>
        {snapshot.students.map(row => <div key={row.userId} style={{ marginBlockEnd: 12 }}>
          <label className="small">Cota de {row.name || 'aluno vinculado'}
            <input type="number" className="field" min={row.used + row.pending} max={snapshot.limit} step="1" required
              value={draft[row.userId] ?? ''} disabled={busy}
              onChange={event => setDraft(previous => ({ ...previous, [row.userId]: event.target.value }))} />
          </label>
          <p className="small muted">{row.used} usados · {row.pending} reservados</p>
        </div>)}
        <Button variant="primary" type="submit" disabled={busy || !valid}>Salvar cotas</Button>
      </form> : <p className="small">Os alunos elegíveis aparecem aqui quando o vínculo é aceito.</p>}
    </>}
    {feedback && <p className="small" role={feedback.status}>{feedback.text}</p>}
    <Button variant="plain" size="sm" type="button" disabled={busy} onClick={() => request()}>Atualizar cotas</Button>
  </section>
}
