import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { api, apiBlob } from '../lib/api.js'
import { Button } from '../components/ui.jsx'
import { confirmSheet } from '../sheets.jsx'
import './admin-challenge-moderation.css'

const QUEUE = '/api/admin/challenges/moderation'
const KIND = new Map([
  ['checkin', 'Check-in denunciado'], ['comment', 'Comentário denunciado'],
  ['member', 'Conta denunciada'], ['screened-comment', 'Comentário em triagem'],
])
const REASON = new Map([
  ['abuse', 'Abuso ou assédio'], ['spam', 'Spam'], ['privacy', 'Privacidade'],
  ['other', 'Outro motivo'], ['explicit', 'Conteúdo explícito'],
])
const DECISION = {
  approve: ['Aprovar comentário', 'Comentário aprovado.'],
  hide: ['Ocultar conteúdo', 'Conteúdo ocultado.'],
  dismiss: ['Arquivar denúncia', 'Denúncia arquivada.'],
  reject: ['Recusar comentário', 'Comentário recusado.'],
}
const date = new Intl.DateTimeFormat('pt-BR', { dateStyle: 'short', timeStyle: 'short' })
const caseKey = item => JSON.stringify([item.challengeId, item.id])
const denied = error => error?.status === 401 || error?.status === 403

function PhotoPreview({ item }) {
  const { challengeId, id, photoBytes } = item
  const [photo, setPhoto] = useState(null)
  useEffect(() => {
    let active = true
    let url
    const query = new URLSearchParams({ challengeId, id })
    apiBlob(`${QUEUE}/photo?${query}`, { expectSize: photoBytes }).then(blob => {
      if (!active) return
      url = URL.createObjectURL(new Blob([blob], { type: 'image/png' }))
      setPhoto({ url })
    }).catch(error => {
      if (!active) return
      setPhoto({ error: denied(error) || error?.status === 404
        ? 'A foto já não está disponível para revisão.' : 'Não foi possível carregar a foto.' })
    })
    return () => {
      active = false
      if (url) URL.revokeObjectURL(url)
    }
  }, [challengeId, id, photoBytes])
  if (!photo) return <p role="status" className="adm-hint">Carregando foto…</p>
  if (photo.error) return <p role="alert" className="adm-hint">{photo.error}</p>
  return <img className="adm-challenge-moderation-photo" src={photo.url} alt="Foto do check-in em revisão" />
}

function ModerationItem({ item, busy, onDecision, openAccount, accountIds }) {
  const heading = useId()
  const preview = useId()
  const [previewSize, setPreviewSize] = useState(null)
  const canSeePhoto = item.kind === 'checkin' && item.canViewPhoto === true && Number.isSafeInteger(item.photoBytes) && item.photoBytes > 0
  const showPhoto = canSeePhoto && previewSize === item.photoBytes
  const screened = item.kind === 'screened-comment'
  const author = typeof item.author?.name === 'string' && item.author.name
  const canSeeAccount = item.kind === 'member' && accountIds?.has(item.author?.id) && openAccount
  const receivedAt = new Date(item.createdAt)
  const dated = Number.isFinite(item.createdAt) && Number.isFinite(receivedAt.getTime())
  useEffect(() => { setPreviewSize(null) }, [canSeePhoto, item.photoBytes])
  const decide = (action, display = action) => {
    const [title] = DECISION[display]
    const apply = () => onDecision(item, action, display)
    if (action === 'hide' || display === 'reject') {
      confirmSheet({ title: `${title}?`,
        message: action === 'hide' ? 'O conteúdo ficará oculto no desafio.' : 'O comentário sairá da triagem sem ser publicado.',
        confirmText: title, danger: true, onConfirm: apply })
    } else apply()
  }
  return <li className="adm-challenge-moderation-item" aria-labelledby={heading}>
    <h3 id={heading}>{typeof item.challengeTitle === 'string' ? item.challengeTitle : 'Desafio'}</h3>
    <p className="adm-challenge-moderation-summary"><strong>{KIND.get(item.kind)}</strong> · {REASON.get(item.reason) || 'Revisão de conteúdo'}</p>
    {(author || dated) && <p className="adm-hint adm-challenge-moderation-meta">
      {author && <>{item.kind === 'member' ? 'Conta' : 'Autor'}: {author}</>}{author && dated && ' · '}
      {dated && <time dateTime={receivedAt.toISOString()}>{date.format(receivedAt)}</time>}
    </p>}
    {typeof item.text === 'string' && item.text && <p className="adm-challenge-moderation-text">{item.text}</p>}
    <div className="adm-actions">
      {canSeePhoto && <Button type="button" size="sm" aria-expanded={showPhoto} aria-controls={preview} onClick={() => setPreviewSize(showPhoto ? null : item.photoBytes)}>
        {showPhoto ? 'Fechar foto' : 'Ver foto denunciada'}
      </Button>}
      {canSeeAccount && <Button type="button" size="sm" onClick={() => openAccount(item.author.id)}>Ver conta</Button>}
      {screened && <Button type="button" size="sm" variant="primary" disabled={busy} onClick={() => decide('approve')}>{DECISION.approve[0]}</Button>}
      {(item.kind === 'checkin' || item.kind === 'comment') && <Button type="button" size="sm" variant="danger" disabled={busy} onClick={() => decide('hide')}>{DECISION.hide[0]}</Button>}
      <Button type="button" size="sm" disabled={busy} onClick={() => decide('dismiss', screened ? 'reject' : 'dismiss')}>
        {DECISION[screened ? 'reject' : 'dismiss'][0]}
      </Button>
    </div>
    {canSeePhoto && <div id={preview} hidden={!showPhoto}>{showPhoto && <PhotoPreview item={item} />}</div>}
  </li>
}

function ModerationQueue({ tick, setUnavailable, openAccount, accountIds }) {
  const [queue, setQueue] = useState(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState(null)
  const [deciding, setDeciding] = useState(false)
  const [feedback, setFeedback] = useState(null)
  const request = useRef(0)
  const alive = useRef(false)
  const running = useRef(false)

  const load = useCallback(async (offset = 0) => {
    const token = ++request.current
    setLoading(true)
    setLoadError(null)
    try {
      const result = await api(`${QUEUE}?offset=${offset}`, { cache: 'no-store' })
      if (token !== request.current) return
      if (!Array.isArray(result?.items)) throw new Error('Unexpected moderation queue')
      const items = result.items.filter(item => item && KIND.has(item.kind) && typeof item.id === 'string' && typeof item.challengeId === 'string')
      const nextOffset = Number.isSafeInteger(result.nextOffset) && result.nextOffset > offset ? result.nextOffset : null
      setQueue(previous => {
        if (!offset) return { items, nextOffset }
        const visible = previous?.items ?? []
        const known = new Set(visible.map(caseKey))
        return { items: [...visible, ...items.filter(item => !known.has(caseKey(item)))], nextOffset }
      })
    } catch (error) {
      if (token !== request.current) return
      if (error?.status === 404) { setUnavailable(true); return }
      if (denied(error)) setQueue(null)
      setLoadError(denied(error) ? 'Seu acesso à fila de moderação não está disponível.' : 'Não foi possível carregar a fila de moderação.')
    } finally {
      if (token === request.current) setLoading(false)
    }
  }, [setUnavailable])

  useEffect(() => {
    alive.current = true
    return () => { alive.current = false }
  }, [])
  useEffect(() => {
    load()
    return () => { request.current++ }
  }, [load, tick])

  const decide = async (item, action, display) => {
    if (running.current || !alive.current) return
    running.current = true
    setDeciding(true)
    setFeedback(null)
    try {
      const { id, challengeId } = item
      const result = await api(QUEUE, { method: 'POST', body: JSON.stringify({ id, challengeId, action }) })
      if (!alive.current) return
      if (result?.ok !== true) throw new Error('Moderation decision was not confirmed')
      setQueue(previous => previous && { ...previous, items: previous.items.filter(entry => caseKey(entry) !== caseKey(item)) })
      setFeedback({ text: DECISION[display][1] })
      load()
    } catch (error) {
      if (!alive.current) return
      if (denied(error)) {
        request.current++
        setLoading(false)
        setQueue(null)
      }
      const changed = error?.status === 404 || error?.status === 409
      setFeedback({ error: true, text: changed ? 'O caso mudou ou já foi encerrado.' : denied(error)
        ? 'Seu acesso à fila de moderação não está disponível.' : 'Não foi possível concluir a ação. Tente novamente.' })
      if (changed) load()
    } finally {
      running.current = false
      if (alive.current) setDeciding(false)
    }
  }

  return <>
    {loading && <p role="status" className="adm-hint">Carregando fila…</p>}
    {deciding && <p role="status" className="adm-hint">Salvando decisão…</p>}
    {feedback && <p role={feedback.error ? 'alert' : 'status'} className="adm-hint">{feedback.text}</p>}
    {loadError && <div className="adm-challenge-moderation-summary">
      <p role="alert">{loadError}</p>
      <Button size="sm" type="button" onClick={() => load()} disabled={loading}>Tentar novamente</Button>
    </div>}
    {!loading && queue && !queue.items.length && queue.nextOffset === null && <p className="adm-empty" role="status">Sem casos pendentes.</p>}
    {queue?.items.length > 0 && <ul className="adm-challenge-moderation-list">
      {queue.items.map(item => <ModerationItem key={caseKey(item)} item={item} busy={loading || deciding} onDecision={decide}
        openAccount={openAccount} accountIds={accountIds} />)}
    </ul>}
    {queue?.nextOffset != null && <Button type="button" size="sm" disabled={loading || deciding} onClick={() => load(queue.nextOffset)}>Carregar mais casos</Button>}
  </>
}

export default function AdminChallengeModeration({ tick, openAccount, accountIds }) {
  const [open, setOpen] = useState(false)
  const [unavailable, setUnavailable] = useState(false)
  const heading = useId()
  const content = useId()
  if (unavailable) return null
  return <section className="card" aria-labelledby={heading}>
    <div className="adm-challenge-moderation-header">
      <h2 id={heading}>Moderação dos Desafios</h2>
      <Button type="button" size="sm" aria-expanded={open} aria-controls={content} onClick={() => setOpen(value => !value)}>
        {open ? 'Fechar fila' : 'Abrir fila'}
      </Button>
    </div>
    <p className="adm-lead">Fila de denúncias e comentários em triagem, exclusiva para administradores.</p>
    <div id={content} hidden={!open}>
      {open && <ModerationQueue tick={tick} setUnavailable={setUnavailable} openAccount={openAccount} accountIds={accountIds} />}
    </div>
  </section>
}
