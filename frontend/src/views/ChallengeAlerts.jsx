import { useEffect, useRef, useState } from 'react'
import Icon from '../components/Icon.jsx'
import { Button } from '../components/ui.jsx'
import { api } from '../lib/api.js'
import './challenge-alerts.css'

const base = '/api/challenges/alerts'
const stamp = new Intl.DateTimeFormat('pt-BR', { dateStyle: 'short', timeStyle: 'short' })
const iconFor = {
  'checkin-approved': 'camera', achievement: 'medal', 'collective-milestone': 'trophy',
  reaction: 'heart', comment: 'chat', 'pair-invite': 'personCircle', 'pair-cheer': 'heart'
}
const sectionFor = { 'collective-milestone': 'feed', 'pair-invite': 'pair', 'pair-cheer': 'pair' }
const pushOptions = [
  ['checkin-approved', 'Check-ins'],
  ['achievement', 'Conquistas'],
  ['reaction', 'Curtidas e incentivos'],
  ['comment', 'Comentários']
]
const route = (id, offset) => base + '?' + new URLSearchParams({ id, offset })
const post = (suffix, body, method = 'POST') => api(base + suffix, { method, body: JSON.stringify(body) })

function failure(error) {
  return error?.status > 0 && error.message ? error.message : 'Não foi possível atualizar os avisos. Tente novamente.'
}

export default function ChallengeAlerts({ challengeId, openActivity }) {
  const [entry, setEntry] = useState(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState(false)
  const generation = useRef(0)
  const locked = useRef(false)

  useEffect(() => {
    const current = ++generation.current
    locked.current = false
    setEntry(null)
    setLoading(true)
    setBusy(false)
    setError('')
    setNotice('')
    api(route(challengeId, 0)).then(value => {
      if (generation.current === current) setEntry(value)
    }, problem => {
      if (generation.current === current) setError(failure(problem))
    }).finally(() => {
      if (generation.current === current) setLoading(false)
    })
    return () => { generation.current++ }
  }, [challengeId])

  async function run(request, settle) {
    if (locked.current) return
    const current = generation.current
    locked.current = true
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const result = await request()
      if (generation.current === current) settle(result)
    } catch (problem) {
      if (generation.current === current) setError(failure(problem))
    } finally {
      if (generation.current === current) {
        locked.current = false
        setBusy(false)
      }
    }
  }
  const refresh = () => api(route(challengeId, 0))
  const markRead = () => run(async () => {
    await post('/read', { id: challengeId, all: true })
    return refresh()
  }, value => { setEntry(value); setNotice('Avisos marcados como lidos.') })
  const followItem = item => {
    const section = sectionFor[item.kind]
    const target = item.checkinId ? { checkinId: item.checkinId }
      : section ? { section } : null
    return run(async () => {
      await post('/read', { id: challengeId, alertId: item.id })
      return target ? null : refresh()
    }, value => {
      if (target) openActivity(target)
      else setEntry(value)
    })
  }
  const loadMore = () => run(() => api(route(challengeId, entry.nextOffset)), value => {
    const combined = new Map(entry.items.map(item => [item.id, item]))
    for (const item of value.items) combined.set(item.id, item)
    setEntry({ ...value, items: [...combined.values()] })
  })
  const share = achievement => run(() => post('/share', { id: challengeId, achievement }), value => {
    setEntry(value)
    setNotice('Conquista compartilhada com quem segue você neste desafio.')
  })
  const delivery = value => run(
    () => post('/preference', { id: challengeId, delivery: value }, 'PATCH'),
    response => { setEntry(response); setNotice('Preferência de avisos salva.') }
  )
  const setPushKind = (kind, enabled) => {
    const pushKinds = pushOptions.map(([id]) => id)
      .filter(id => id === kind ? enabled : entry.pushKinds.includes(id))
    return run(() => post('/preference', { id: challengeId, pushKinds }, 'PATCH'), response => {
      setEntry(current => ({ ...current, pushKinds: response?.pushKinds }))
      setNotice('Tipos de aviso salvos.')
    })
  }

  return <div className="challenge-alerts">
    {error && <p className="intg-problem" role="alert">{error}</p>}
    {notice && <p role="status" className="intg-lead">{notice}</p>}
    {loading && <p role="status">Carregando avisos…</p>}
    {!loading && !entry && <Button type="button" disabled={busy} onClick={() => run(refresh, setEntry)}>Tentar novamente</Button>}
    {entry && <>
      <section className="card challenge-card" aria-labelledby="challenge-inbox-heading">
        <div className="challenge-alerts-heading">
          <h2 id="challenge-inbox-heading">Caixa de avisos</h2>
          {entry.unreadCount > 0 && <span>{entry.unreadCount} {entry.unreadCount === 1 ? 'novo' : 'novos'}</span>}
        </div>
        {entry.items.length > 0 ? <ul className="challenge-alerts-list">
          {entry.items.map(item => <li key={item.id}>
            <button type="button" className="challenge-alert" data-unread={!item.read}
              disabled={busy} onClick={() => followItem(item)}>
              <span className="challenge-alert-icon"><Icon name={iconFor[item.kind] || 'bell'} /></span>
              <span className="challenge-alert-description">
                {!item.read && <span className="challenge-alert-new">Novo</span>}
                {item.actor && <strong>{item.actor}</strong>}
                <span>{item.text}</span>
                {Number.isFinite(item.createdAt) && <time dateTime={new Date(item.createdAt).toISOString()}>{stamp.format(item.createdAt)}</time>}
              </span>
              <Icon name="chevronRight" />
            </button>
          </li>)}
        </ul> : <p className="intg-lead">As atividades compartilhadas por quem você segue e os incentivos aos seus check-ins vão aparecer aqui.</p>}
        <div className="challenge-alerts-actions">
          {entry.unreadCount > 0 && <Button type="button" variant="tinted" disabled={busy} onClick={markRead}>Marcar todos como lidos</Button>}
          {entry.nextOffset != null && <Button type="button" disabled={busy} onClick={loadMore}>Mais avisos</Button>}
        </div>
      </section>
      <section className="card challenge-card" aria-labelledby="challenge-delivery-heading">
        <h2 id="challenge-delivery-heading">Avisos no navegador</h2>
        <p className="intg-lead" id="challenge-delivery-help">{entry.browserReady
          ? 'Os avisos respeitam seu navegador escolhido, a pausa e o horário silencioso.'
          : 'Ative as notificações em um navegador do BudBoost para receber avisos fora do app.'}</p>
        <label className="intg-field">
          <span className="intg-label">Frequência neste desafio</span>
          <select className="field" value={entry.delivery} onChange={e => delivery(e.target.value)}
            disabled={busy} aria-describedby="challenge-delivery-help">
            <option value="off">Só na caixa de avisos</option>
            <option value="immediate" disabled={!entry.browserReady}>Quando houver novidades</option>
            <option value="daily" disabled={!entry.browserReady}>Resumo diário a partir das 18h</option>
          </select>
        </label>
        {Array.isArray(entry.pushKinds) && <fieldset className="challenge-push-kinds" disabled={busy} aria-describedby="challenge-push-help">
          <legend>Tipos de aviso</legend>
          <p className="intg-lead" id="challenge-push-help">
            Escolha quais avisos chegam pelo navegador neste desafio. A caixa reúne todos os seus avisos.
          </p>
          <div className="challenge-push-options">
            {pushOptions.map(([kind, label]) => <label key={kind}>
              <input type="checkbox" checked={entry.pushKinds.includes(kind)}
                onChange={event => setPushKind(kind, event.currentTarget.checked)} />
              {label}
            </label>)}
          </div>
        </fieldset>}
      </section>
      {entry.achievements.length > 0 && <section className="card challenge-card" aria-labelledby="challenge-share-heading">
        <h2 id="challenge-share-heading">Compartilhar conquistas</h2>
        <p className="intg-lead">Você escolhe o que compartilhar. Quem segue você vê o nome da conquista.</p>
        <ul className="challenge-alerts-list">
          {entry.achievements.map(item => <li key={item.key} className="challenge-share-row">
            <span><Icon name="medal" />{item.label}</span>
            {item.shared ? <span className="muted">Compartilhada</span>
              : <Button variant="tinted" type="button" aria-label={`Compartilhar ${item.label}`}
                disabled={busy} onClick={() => share(item.key)}>Compartilhar</Button>}
          </li>)}
        </ul>
      </section>}
    </>}
  </div>
}
