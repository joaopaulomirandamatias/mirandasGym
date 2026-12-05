import { useEffect, useId, useRef, useState } from 'react'
import { Button } from '../components/ui.jsx'
import { api } from '../lib/api.js'
import { fmtDate } from '../lib/format.js'
import { confirmSheet } from '../sheets.jsx'
import './challenge-pair.css'

const endpoint = '/api/challenges/pair'
const cheers = [
  { code: 'boa', label: 'Boa!', icon: 'sparkles' },
  { code: 'bora', label: 'Bora treinar!', icon: 'bolt' },
  { code: 'constancia', label: 'Valeu pela constância!', icon: 'heart' },
]
const stamp = new Intl.DateTimeFormat('pt-BR', { dateStyle: 'short', timeStyle: 'short' })
const days = value => `${value} ${value === 1 ? 'dia' : 'dias'}`
const nameOf = participant => participant.name || 'Participante'
const readPair = challengeId => api(endpoint + '?' + new URLSearchParams({ id: challengeId }), { cache: 'no-store' })
const messageOf = (error, fallback) => error?.status > 0 && error.message ? error.message : fallback
const emptyScreen = { view: null, phase: 'loading', error: '', notice: '' }

function InviteForm({ available, busy, invite }) {
  const [selected, setSelected] = useState('')
  const participant = available.find(member => member.id === selected)
  if (!available.length) return <p>Nenhum participante está disponível para receber convite neste momento.</p>
  return <form className="challenge-pair-form" onSubmit={event => {
    event.preventDefault()
    if (participant) invite(participant.id)
  }}>
    <label className="intg-field">
      <span className="intg-label">Participante para convidar</span>
      <select className="field" value={participant?.id || ''} required disabled={busy}
        onChange={event => setSelected(event.currentTarget.value)}>
        <option value="" disabled>Selecione uma pessoa</option>
        {available.map(member => <option value={member.id} key={member.id}>{nameOf(member)}</option>)}
      </select>
    </label>
    <div className="challenge-pair-actions">
      <Button type="submit" variant="primary" disabled={busy || !participant}>Enviar convite privado</Button>
    </div>
  </form>
}

function GoalForm({ busy, propose }) {
  const [target, setTarget] = useState('')
  const value = Number(target)
  const valid = Number.isInteger(value) && value >= 1 && value <= 14
  return <form className="challenge-pair-form" onSubmit={event => {
    event.preventDefault()
    if (valid) propose(value)
  }}>
    <label className="intg-field">
      <span className="intg-label">Dias de treino somados entre vocês</span>
      <input className="field" type="number" min={1} max={14} step={1} inputMode="numeric"
        disabled={busy} value={target} onChange={event => setTarget(event.currentTarget.value)} required />
    </label>
    <div className="challenge-pair-actions">
      <Button type="submit" variant="tinted" disabled={busy || !valid}>Propor meta</Button>
    </div>
  </form>
}

function WeeklyGoal({ goal, weekStart, name, busy, propose, confirm }) {
  const current = goal?.weekStart === weekStart ? goal : null
  return <div className="challenge-pair-block">
    <h3>Meta semanal</h3>
    <p className="small muted">Semana de <time dateTime={weekStart}>{fmtDate(weekStart)}</time>. Só contam check-ins compartilhados e aprovados desde a formação da dupla.</p>
    {current?.confirmed ? <>
      <p><strong>{current.completedDays} de {days(current.targetDays)}</strong>{current.completedDays >= current.targetDays && ' · Meta alcançada'}</p>
      <progress className="challenge-pair-progress" max={current.targetDays}
        value={Math.min(current.completedDays, current.targetDays)} aria-label="Progresso da meta da dupla" />
    </> : current ? <>
      <p>{current.proposedByMe ? 'Você propôs ' : `${name} propôs `}<strong>{days(current.targetDays)}</strong> de treino nesta semana.</p>
      {current.proposedByMe
        ? <p className="small muted">Aguardando a confirmação de {name}.</p>
        : <div className="challenge-pair-actions">
          <Button type="button" variant="tinted" disabled={busy}
            onClick={() => confirm(current.targetDays, current.weekStart)}>Confirmar meta</Button>
        </div>}
    </> : <GoalForm key={weekStart} busy={busy} propose={target => propose(target, weekStart)} />}
  </div>
}

function PairCheers({ entries, name, busy, cheer }) {
  const recent = entries.flatMap(entry => {
    const phrase = cheers.find(item => item.code === entry.code)
    const createdAt = new Date(entry.createdAt)
    return phrase && Number.isFinite(createdAt.getTime()) ? [{ ...entry, phrase: phrase.label, createdAt }] : []
  }).sort((a, b) => b.createdAt - a.createdAt)
  return <div className="challenge-pair-block">
    <h3>Incentivos</h3>
    <div className="challenge-pair-actions" role="group" aria-label="Enviar incentivo privado">
      {cheers.map(({ code, label, icon }) => <Button key={code} type="button" variant="tinted" icon={icon}
        disabled={busy} onClick={() => cheer(code)}>{label}</Button>)}
    </div>
    {recent.length > 0 && <ul className="challenge-pair-cheers" aria-label="Incentivos recentes">
      {recent.map(entry => <li key={entry.id}>
        <span><strong>{entry.mine ? 'Você' : name}</strong> · {entry.phrase}</span>
        <time className="small muted" dateTime={entry.createdAt.toISOString()}>{stamp.format(entry.createdAt)}</time>
      </li>)}
    </ul>}
  </div>
}

function PairPanel({ challengeId }) {
  const heading = useId()
  const [screen, setScreen] = useState(emptyScreen)
  const session = useRef(null)

  async function request(task, message = '') {
    const scope = session.current
    if (!scope || scope.locked) return
    scope.locked = true
    setScreen(prev => ({ ...prev, phase: message ? 'saving' : 'loading', error: '', notice: '' }))
    try {
      const value = await task()
      if (session.current === scope) setScreen({ view: value, phase: null, error: '', notice: message })
    } catch (error) {
      if (session.current !== scope) return
      const failure = messageOf(error, message
        ? 'Não foi possível salvar. Tente novamente.'
        : 'Não foi possível carregar sua dupla. Tente novamente.')
      const stale = message && error?.status === 409
      const inaccessible = [401, 403, 404].includes(error?.status)
      if (stale) {
        setScreen({ view: null, phase: 'loading', error: '', notice: '' })
        const updated = await readPair(challengeId).catch(() => null)
        if (session.current === scope) setScreen({ view: updated, phase: null, error: failure, notice: '' })
      } else {
        setScreen(prev => ({ ...prev, view: inaccessible ? null : prev.view, phase: null, error: failure }))
      }
    } finally {
      scope.locked = false
    }
  }

  const load = () => request(() => readPair(challengeId))
  useEffect(() => {
    session.current = { locked: false }
    void load()
    return () => { session.current = null }
  }, [challengeId])

  const send = (operation, data, message) => request(() => api(endpoint, {
    method: 'POST',
    body: JSON.stringify({ id: challengeId, operation, ...data }),
  }), message)

  const { view, phase, error, notice } = screen
  const busy = phase !== null
  const pair = view?.pair
  const name = pair ? nameOf(pair.partner) : ''
  const change = (operation, message, data) => send(operation, { pairId: pair.id, ...data }, message)
  const end = () => {
    const scope = session.current
    if (scope?.locked) return
    confirmSheet({
      title: 'Encerrar a dupla?',
      message: `A meta em comum e os incentivos privados com ${name} deixam de estar disponíveis.`,
      confirmText: 'Encerrar dupla', cancelText: 'Manter dupla', danger: true,
      onConfirm: () => {
        if (session.current === scope) return change('end', 'Dupla encerrada.')
      },
    })
  }

  return <section className="card challenge-card challenge-pair" aria-labelledby={heading}>
    <h2 id={heading}>Dupla de incentivo</h2>
    <p className="intg-lead">Convide alguém do desafio para combinar uma meta e trocar incentivos em particular.</p>
    {phase === 'loading' && <p role="status">Carregando sua dupla…</p>}
    {phase === 'saving' && <p role="status">Salvando…</p>}
    {notice && <p role="status">{notice}</p>}
    {error && <p className="intg-problem" role="alert">{error}</p>}
    {!view && !busy && <Button type="button" onClick={load}>Tentar novamente</Button>}
    {view && !pair && <InviteForm available={view.available} busy={busy}
      invite={userId => send('invite', { userId }, 'Convite privado enviado.')} />}
    {pair?.status === 'incoming' && <>
      <p><strong>{name}</strong> convidou você para formar uma dupla.</p>
      <div className="challenge-pair-actions">
        <Button type="button" variant="primary" disabled={busy}
          onClick={() => change('accept', 'Dupla formada.')}>Aceitar convite</Button>
        <Button type="button" disabled={busy} onClick={() => change('end', 'Convite recusado.')}>Recusar convite</Button>
      </div>
    </>}
    {pair?.status === 'outgoing' && <>
      <p>Aguardando a resposta de <strong>{name}</strong>.</p>
      <div className="challenge-pair-actions">
        <Button type="button" disabled={busy} onClick={() => change('end', 'Convite cancelado.')}>Cancelar convite</Button>
        <Button type="button" disabled={busy} onClick={load}>Atualizar dupla</Button>
      </div>
    </>}
    {pair?.status === 'active' && <>
      <p>Você está em dupla com <strong>{name}</strong>.</p>
      <WeeklyGoal goal={pair.goal} weekStart={view.weekStart} name={name} busy={busy}
        propose={(targetDays, weekStart) => change('goal', 'Meta enviada para confirmação.', { targetDays, weekStart })}
        confirm={(targetDays, weekStart) => change('confirm-goal', 'Meta confirmada.', { targetDays, weekStart })} />
      <PairCheers entries={pair.cheers} name={name} busy={busy}
        cheer={code => change('cheer', 'Incentivo enviado.', { code })} />
      <div className="challenge-pair-block challenge-pair-actions">
        <Button type="button" disabled={busy} onClick={load}>Atualizar dupla</Button>
        <Button type="button" variant="danger" disabled={busy} onClick={end}>Encerrar dupla</Button>
      </div>
    </>}
  </section>
}

export default function ChallengePair({ challengeId }) {
  return challengeId ? <PairPanel key={challengeId} challengeId={challengeId} /> : null
}
