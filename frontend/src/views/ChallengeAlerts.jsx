import { useEffect, useRef, useState } from 'react'
import Icon from '../components/Icon.jsx'
import { Button } from '../components/ui.jsx'
import { api } from '../lib/api.js'
import { publishWithRules } from '../components/CommunityRules.jsx'
import ChallengeCheckinActions from './ChallengeCheckinActions.jsx'
import './challenge-alerts.css'

const base = '/api/challenges/alerts'
const stamp = new Intl.DateTimeFormat('pt-BR', { dateStyle: 'short', timeStyle: 'short' })
const iconFor = {
  'checkin-approved': 'camera', achievement: 'medal', 'collective-milestone': 'trophy',
  reaction: 'heart', comment: 'chat', reply: 'chat', 'pair-invite': 'personCircle', 'pair-cheer': 'heart'
}
const sectionFor = { 'collective-milestone': 'feed', 'pair-invite': 'pair', 'pair-cheer': 'pair' }
const pushOptions = [
  ['checkin-approved', 'Check-ins'],
  ['achievement', 'Conquistas'],
  ['reaction', 'Curtidas e incentivos'],
  ['comment', 'Comentários']
]
const audienceOptions = [
  ['following', 'Quem eu sigo'],
  ['group', 'Toda a turma'],
  ['interactions', 'Só interações comigo']
]
const nameOrder = new Intl.Collator('pt-BR', { sensitivity: 'base' })
const route = (id, offset) => base + '?' + new URLSearchParams({ id, offset })
const post = (suffix, body, method = 'POST') => api(base + suffix, { method, body: JSON.stringify(body) })

function failure(error) {
  return error?.status > 0 && error.message ? error.message : 'Não foi possível atualizar os avisos. Tente novamente.'
}

function NewsPreferences({ entry, busy, saveAudience, saveMute, useDaily }) {
  const [personId, setPersonId] = useState('')
  const people = [...entry.newsPeople].sort((a, b) => nameOrder.compare(a.name, b.name))
  const person = people.find(row => row.id === personId)

  return <section className="card challenge-card" aria-labelledby="challenge-news-heading">
    <h2 id="challenge-news-heading">Novidades da turma</h2>
    <p className="intg-lead" id="challenge-news-help">
      Escolha de quem receber novos check-ins e conquistas compartilhados. Comentários e incentivos aos seus check-ins continuam na caixa de avisos.
    </p>
    {entry.browserReady && <p className="small muted" id="challenge-news-digest">
      Para acompanhar a turma toda, o resumo diário reúne as novidades em um aviso.
    </p>}
    <label className="intg-field">
      <span className="intg-label">De quem você quer receber novidades?</span>
      <select className="field" id="challenge-news-audience" value={entry.newsAudience} onChange={event => saveAudience(event.currentTarget.value)}
        disabled={busy} aria-describedby={entry.browserReady ? 'challenge-news-help challenge-news-digest' : 'challenge-news-help'}>
        {audienceOptions.map(([id, label]) => <option key={id} value={id}>{label}</option>)}
      </select>
    </label>
    {entry.browserReady && entry.newsAudience === 'group' && entry.delivery !== 'daily' &&
      <Button type="button" variant="tinted" disabled={busy} onClick={useDaily}>Usar resumo diário</Button>}

    {people.length > 0 && <div className="challenge-news-people">
      <p className="intg-lead" id="challenge-mute-help">Silencie os check-ins e as conquistas de um colega só neste desafio. Você continua vendo as publicações e seguindo a pessoa.</p>
      <label className="intg-field">
        <span className="intg-label">Silenciar novidades por colega</span>
        <select className="field" id="challenge-mute-person" value={person?.id ?? ''} onChange={event => setPersonId(event.currentTarget.value)}
          disabled={busy} aria-describedby="challenge-mute-help">
          <option value="">Escolher colega</option>
          {people.map(row => <option key={row.id} value={row.id}>{row.name}{row.muted ? ' (silenciado)' : ''}</option>)}
        </select>
      </label>
      <Button type="button" variant="tinted" disabled={busy || !person} onClick={() => saveMute(person.id, !person.muted)}>
        {person?.muted ? 'Voltar a receber novidades' : 'Silenciar novidades'}
      </Button>
    </div>}
  </section>
}

export default function ChallengeAlerts({ challengeId, openActivity, onReaction, reactionUpdates }) {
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
    const target = item.kind === 'achievement' && item.achievementPublicationId
      ? { achievementPublicationId: item.achievementPublicationId }
      : item.checkinId ? { checkinId: item.checkinId } : section ? { section } : null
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
  const share = achievement => run(() => publishWithRules(() => post('/share', { id: challengeId, achievement })), value => {
    setEntry(value)
    setNotice('Conquista compartilhada neste desafio.')
  })
  const savePreference = (fields, success) => run(
    () => post('/preference', { id: challengeId, ...fields }, 'PATCH'),
    response => { setEntry(response); setNotice(success) }
  )
  const delivery = value => savePreference({ delivery: value }, 'Preferência de avisos salva.')
  const weekly = weeklySummary => savePreference({ weeklySummary }, weeklySummary ? 'Aviso semanal ativado.' : 'Aviso semanal desativado.')
  const changeAudience = newsAudience => savePreference({ newsAudience }, 'Preferência de novidades salva.')
  const changeMute = (userId, muted) => savePreference({ mute: { userId, muted } }, muted ? 'Novidades silenciadas.' : 'Novidades reativadas.')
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
            {item.kind === 'checkin-approved' && <ChallengeCheckinActions challengeId={challengeId} checkinId={item.checkinId}
              myReaction={item.myReaction} reactionUpdate={reactionUpdates?.get(item.checkinId)} name={item.actor || 'Participante'} disabled={busy}
              onComments={() => followItem(item)} onReaction={onReaction} />}
          </li>)}
        </ul> : <p className="intg-lead">As novidades que você escolheu receber e os incentivos aos seus check-ins vão aparecer aqui.</p>}
        <div className="challenge-alerts-actions">
          {entry.unreadCount > 0 && <Button type="button" variant="tinted" disabled={busy} onClick={markRead}>Marcar todos como lidos</Button>}
          {entry.nextOffset != null && <Button type="button" disabled={busy} onClick={loadMore}>Mais avisos</Button>}
        </div>
      </section>
      {audienceOptions.some(([id]) => id === entry.newsAudience) && Array.isArray(entry.newsPeople) &&
        <NewsPreferences key={challengeId} entry={entry} busy={busy} saveAudience={changeAudience} saveMute={changeMute}
          useDaily={() => delivery('daily')} />}
      <section className="card challenge-card" aria-labelledby="challenge-delivery-heading">
        <h2 id="challenge-delivery-heading">Avisos no navegador</h2>
        <p className="intg-lead" id="challenge-delivery-help">{entry.browserReady
          ? 'Os avisos respeitam seu navegador escolhido, a pausa e o horário silencioso.'
          : 'Ative as notificações em um navegador do BudBoost para receber avisos fora do app.'}</p>
        <label className="intg-field">
          <span className="intg-label">{typeof entry.weeklySummary === 'boolean' ? 'Frequência dos outros avisos' : 'Frequência neste desafio'}</span>
          <select className="field" value={entry.delivery} onChange={e => delivery(e.target.value)}
            disabled={busy} aria-describedby="challenge-delivery-help">
            <option value="off">Só na caixa de avisos</option>
            <option value="immediate" disabled={!entry.browserReady}>Quando houver novidades</option>
            <option value="daily" disabled={!entry.browserReady}>Resumo diário a partir das 18h</option>
          </select>
        </label>
        {typeof entry.weeklySummary === 'boolean' && <div className="challenge-weekly-opt-in">
          <label>
            <input type="checkbox" checked={entry.weeklySummary}
              disabled={busy || (!entry.browserReady && !entry.weeklySummary)} aria-describedby="challenge-weekly-help"
              onChange={event => weekly(event.currentTarget.checked)} />
            Receber o resumo semanal
          </label>
          <p className="intg-lead" id="challenge-weekly-help">A partir de segunda às 18h no fuso do desafio, quando houver destaques da semana anterior publicados após a ativação e permitidos pelas suas preferências.</p>
        </div>}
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
        <p className="intg-lead">{entry.newsAudience
          ? 'Quem segue você ou recebe novidades da turma pode receber o nome da conquista que você compartilhar.'
          : 'Você escolhe o que compartilhar. Quem segue você vê o nome da conquista.'}</p>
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
