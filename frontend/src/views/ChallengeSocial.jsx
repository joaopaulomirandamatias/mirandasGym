import { useEffect, useId, useRef, useState } from 'react'
import { api } from '../lib/api.js'
import { Button, TextArea } from '../components/ui.jsx'
import { confirmSheet } from '../sheets.jsx'

const root = '/api/challenges'
const url = (route, params) => root + route + (params ? '?' + new URLSearchParams(params) : '')
const send = (route, body) => api(url(route), { method: 'POST', body: JSON.stringify(body) })
const nameOf = user => user?.name || 'Participante'
const reasons = {
  abuse: 'Ofensa ou assédio',
  spam: 'Spam',
  privacy: 'Privacidade',
  other: 'Outro motivo',
}
const reactions = [
  { id: 'like', label: 'Curtir', icon: 'heart' },
  { id: 'cheer', label: 'Boa!', icon: 'sparkles' },
  { id: 'together', label: 'Bora juntos', icon: 'bolt' },
]
const number = new Intl.NumberFormat('pt-BR')
const formatError = (error, fallback) => error?.status > 0 && error.message ? error.message : fallback

function Problem({ children }) {
  return children ? <p className="intg-problem" role="alert">{children}</p> : null
}

function useSocialAction(onUnavailable) {
  const live = useRef(false)
  const running = useRef(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => {
    live.current = true
    return () => { live.current = false }
  }, [])
  async function run(request, done) {
    if (!live.current || running.current) return
    running.current = true
    setBusy(true)
    setError('')
    try {
      const result = await request()
      if (live.current) done(result)
    } catch (error) {
      if (live.current) {
        if (onUnavailable && [401, 403, 404].includes(error?.status)) onUnavailable()
        else setError(formatError(error, 'Não foi possível concluir. Tente novamente.'))
      }
    } finally {
      running.current = false
      if (live.current) setBusy(false)
    }
  }
  return { run, busy, error }
}

function useSocialPages(route, params, field) {
  const [page, setPage] = useState({ items: [], nextOffset: null, loaded: false, busy: true, error: '', unavailable: false })
  const request = useRef(null)
  async function load(offset = 0) {
    if (request.current) return
    const controller = new AbortController()
    request.current = controller
    setPage(old => ({ ...old, busy: true, error: '' }))
    try {
      const result = await api(url(route, { ...params, ...(offset ? { offset } : {}) }), { signal: controller.signal })
      if (!Array.isArray(result?.[field])) throw new Error('Invalid page')
      if (controller.signal.aborted) return
      setPage(old => {
        const items = new Map(offset ? old.items.map(item => [item.id, item]) : [])
        for (const entry of result[field]) items.set(entry.id, entry)
        return { items: [...items.values()], nextOffset: result.nextOffset, loaded: true, busy: false, error: '', unavailable: false }
      })
    } catch (error) {
      if (controller.signal.aborted) return
      const unavailable = [401, 403, 404].includes(error?.status)
      setPage(old => ({ ...old, ...(unavailable ? { items: [], nextOffset: null } : {}), busy: false, unavailable,
        error: formatError(error, 'Não foi possível carregar. Tente novamente.') }))
    } finally {
      if (request.current === controller) request.current = null
    }
  }
  useEffect(() => {
    load()
    return () => { request.current?.abort(); request.current = null }
  }, [])
  const include = item => setPage(old => old.items.some(entry => entry.id === item.id)
    ? old : { ...old, items: [...old.items, item] })
  return { ...page, load, include }
}

function ReportButton({ identity, commentId, onUnavailable }) {
  const [open, setOpen] = useState(false)
  const [sent, setSent] = useState(false)
  const id = useId()
  const action = useSocialAction(onUnavailable)
  const label = commentId ? 'Denunciar comentário' : 'Denunciar check-in'
  const submit = event => {
    event.preventDefault()
    const reason = new FormData(event.currentTarget).get('reason')
    action.run(() => send('/report', { ...identity, ...(commentId ? { commentId } : {}), reason }), () => {
      setOpen(false)
      setSent(true)
    })
  }
  if (sent) return <span className="small muted" role="status">Denúncia enviada.</span>
  return <div className="challenge-report-control">
    <Button type="button" variant="ghost" icon="flag" aria-expanded={open} aria-controls={open ? id : undefined}
      onClick={() => setOpen(v => !v)}>{label}</Button>
    {open && <form id={id} className="challenge-report-form" onSubmit={submit}>
      <label className="intg-field"><span className="intg-label">Motivo da denúncia</span>
        <select className="field" name="reason" defaultValue="" required disabled={action.busy}>
          <option value="" disabled>Selecione um motivo</option>
          {Object.entries(reasons).map(([value, text]) => <option key={value} value={value}>{text}</option>)}
        </select>
      </label>
      <Button type="submit" variant="tinted" disabled={action.busy}>{action.busy ? 'Enviando…' : 'Enviar denúncia'}</Button>
      <Problem>{action.error}</Problem>
    </form>}
  </div>
}

function Comments({ identity, userId, countBy, hideSocial }) {
  const pages = useSocialPages('/comments', identity, 'comments')
  const action = useSocialAction(hideSocial)
  const [draft, setDraft] = useState('')
  const [notice, setNotice] = useState('')
  const attempt = useRef(null)
  const sendComment = event => {
    event.preventDefault()
    const text = draft.trim()
    if (!text) return
    if (attempt.current?.text !== text) attempt.current = { text, requestId: globalThis.crypto?.randomUUID?.() }
    action.run(() => send('/comment', { ...identity, ...attempt.current }), result => {
      if (!result?.comment) return
      if (!pages.items.some(item => item.id === result.comment.id)) countBy(1)
      pages.include(result.comment)
      setDraft('')
      attempt.current = null
      setNotice('Comentário publicado.')
    })
  }
  const remove = commentId => confirmSheet({
    title: 'Apagar seu comentário?', message: 'O comentário será removido do check-in.',
    confirmText: 'Apagar comentário', cancelText: 'Cancelar', danger: true,
    onConfirm: () => action.run(() => api(url('/comment', { ...identity, commentId }), { method: 'DELETE' }), () => {
      countBy(-1)
      pages.load()
      setNotice('Comentário apagado.')
    }),
  })
  useEffect(() => { if (pages.unavailable) hideSocial() }, [pages.unavailable])
  if (pages.unavailable) return null
  return <div className="challenge-comments">
    {notice && <p className="small muted" role="status">{notice}</p>}
    {pages.busy && <p className="small muted" role="status">Carregando comentários…</p>}
    <Problem>{pages.error}</Problem>
    {pages.error && <Button type="button" onClick={() => pages.load()}>Recarregar comentários</Button>}
    {pages.loaded && !pages.items.length && !pages.busy && <p className="small muted">Nenhum comentário neste check-in.</p>}
    {pages.items.length > 0 && <ul className="challenge-social-list">
      {[...pages.items].sort((a, b) => a.createdAt - b.createdAt).map(comment => {
        const own = comment.user.id === userId
        return <li key={comment.id} className="challenge-comment">
          <strong>{own ? 'Você' : nameOf(comment.user)}</strong>
          <p>{comment.text}</p>
          {own
            ? <Button type="button" variant="ghost" disabled={action.busy} onClick={() => remove(comment.id)}>Apagar comentário</Button>
            : <ReportButton identity={identity} commentId={comment.id} onUnavailable={hideSocial} />}
        </li>
      })}
    </ul>}
    {pages.nextOffset != null && <Button type="button" disabled={pages.busy} onClick={() => pages.load(pages.nextOffset)}>
      Ver mais comentários
    </Button>}
    {pages.loaded && <form className="challenge-comment-form" onSubmit={sendComment}>
      <label className="intg-field">
        <span className="intg-label">Escreva um comentário</span>
        <TextArea name="text" rows={2} value={draft} onChange={event => setDraft(event.target.value)} required
          maxLength={280} disabled={action.busy || pages.busy} />
      </label>
      <Button type="submit" variant="tinted" disabled={action.busy || pages.busy || !draft.trim()}>
        {action.busy ? 'Enviando…' : 'Comentar'}
      </Button>
      <Problem>{action.error}</Problem>
    </form>}
  </div>
}

export function CheckinSocial({ identity, value, userId, own, onUnavailable }) {
  const action = useSocialAction(onUnavailable)
  const [social, setSocial] = useState(value)
  const [open, setOpen] = useState(false)
  const commentsId = useId()
  useEffect(() => { setSocial(value) }, [value])
  const react = reaction => action.run(() => send('/reaction', { ...identity,
    reaction: social.myReaction === reaction ? null : reaction,
  }), result => { if (result?.social) setSocial(result.social) })
  const countBy = difference => setSocial(current => ({ ...current, commentCount: Math.max(0, current.commentCount + difference) }))
  return <div className="challenge-social">
    <div className="challenge-social-actions" role="group" aria-label="Interações deste check-in">
      {reactions.map(({ id, label, icon }) => <Button type="button" key={id} icon={icon}
        variant={social.myReaction === id ? 'tinted' : 'ghost'} aria-pressed={social.myReaction === id}
        disabled={action.busy} onClick={() => react(id)}>
        {label} <span className="challenge-reaction-count">{number.format(social.reactionCounts[id] || 0)}</span>
      </Button>)}
      <Button type="button" variant="ghost" icon="chat" aria-expanded={open} aria-controls={open ? commentsId : undefined}
        onClick={() => setOpen(v => !v)}>
        {number.format(social.commentCount)} {social.commentCount === 1 ? 'comentário' : 'comentários'}
      </Button>
      {!own && <ReportButton identity={identity} onUnavailable={onUnavailable} />}
    </div>
    <Problem>{action.error}</Problem>
    {open && <div id={commentsId}><Comments identity={identity} userId={userId} countBy={countBy} hideSocial={onUnavailable} /></div>}
  </div>
}

export function ChallengePeople({ challengeId, ranking, userId, relationships, done }) {
  const action = useSocialAction()
  const [query, setQuery] = useState('')
  const following = new Set(relationships.following)
  const blocked = new Set(relationships.blocked)
  const peers = new Map(ranking.filter(row => row.user.id !== userId).map(row => [row.user.id, row.user]))
  const blockedMembers = new Map((relationships.blockedMembers || []).map(user => [user.id, user]))
  for (const id of blocked) if (!peers.has(id)) peers.set(id, blockedMembers.get(id) || { id, name: 'Participante bloqueado' })
  const visible = [...peers.values()].filter(member => nameOf(member).toLocaleLowerCase('pt-BR').includes(query.trim().toLocaleLowerCase('pt-BR')))
  const change = (peer, operation) => action.run(() => send('/relationship', { id: challengeId, userId: peer.id, operation }),
    () => done({
      follow: 'Você está seguindo este participante.',
      unfollow: 'Você deixou de seguir este participante.',
      block: 'Participante bloqueado neste desafio.',
      unblock: 'Participante desbloqueado.',
    }[operation]))
  const block = peer => confirmSheet({
    title: 'Bloquear participante?',
    message: 'Vocês deixam de ver as atividades um do outro neste desafio e deixam de se seguir.',
    confirmText: 'Bloquear', cancelText: 'Cancelar', danger: true,
    onConfirm: () => change(peer, 'block'),
  })
  return <div className="card challenge-card challenge-social-panel">
    <h3>Pessoas do desafio</h3>
    {peers.size > 8 && <label className="intg-field"><span className="intg-label">Buscar participante</span>
      <input type="search" className="field" value={query} onChange={event => setQuery(event.target.value)} />
    </label>}
    {!visible.length && <p className="muted">Nenhum participante para mostrar.</p>}
    <ul className="challenge-social-list challenge-people">
      {visible.map(peer => {
        const name = nameOf(peer)
        const isBlocked = blocked.has(peer.id)
        const isFollowing = following.has(peer.id)
        const label = isFollowing ? 'Deixar de seguir' : 'Seguir'
        return <li key={peer.id}>
          <strong>{name}</strong>
          <div className="challenge-social-actions">
            {!isBlocked && <Button type="button" variant={isFollowing ? 'ghost' : 'tinted'} disabled={action.busy}
              aria-label={label + ' ' + name} onClick={() => change(peer, isFollowing ? 'unfollow' : 'follow')}>{label}</Button>}
            <Button type="button" variant="ghost" disabled={action.busy}
              aria-label={(isBlocked ? 'Desbloquear ' : 'Bloquear ') + name}
              onClick={() => isBlocked ? change(peer, 'unblock') : block(peer)}>{isBlocked ? 'Desbloquear' : 'Bloquear'}</Button>
          </div>
        </li>
      })}
    </ul>
    <Problem>{action.error}</Problem>
  </div>
}

export function ChallengeReports({ challengeId, done }) {
  const pages = useSocialPages('/reports', { id: challengeId }, 'reports')
  const action = useSocialAction()
  const moderate = (reportId, selection) => action.run(() => send('/moderate', { id: challengeId, reportId, action: selection }),
    () => done(selection === 'hide' ? 'Conteúdo ocultado no grupo.' : 'Denúncia encerrada.'))
  const hide = report => confirmSheet({
    title: report.commentId ? 'Ocultar o comentário?' : 'Ocultar esta publicação?',
    message: report.commentId ? 'O comentário sairá da conversa do grupo.' : 'A foto e as interações deste check-in saem do feed do grupo.',
    confirmText: 'Ocultar conteúdo', cancelText: 'Cancelar', danger: true,
    onConfirm: () => moderate(report.id, 'hide'),
  })
  return <div className="card challenge-card challenge-social-panel">
    <h3>Denúncias do desafio</h3>
    {pages.busy && <p role="status">Consultando denúncias…</p>}
    <Problem>{pages.error || action.error}</Problem>
    {pages.loaded && !pages.items.length && !pages.unavailable && <p className="muted">Nenhuma denúncia para revisar.</p>}
    <ul className="challenge-social-list">
      {pages.items.map(report => <li key={report.id} className="challenge-comment">
        <strong>{report.commentId ? 'Comentário' : 'Check-in'} de {nameOf(report.author)}</strong>
        <p>{reasons[report.reason] || 'Motivo em revisão'}</p>
        {report.restricted === true && <p className="small muted">Conteúdo com acesso restrito.</p>}
        {typeof report.comment?.text === 'string' && <p>{report.comment.text}</p>}
        <div className="challenge-social-actions">
          <Button type="button" variant="danger" disabled={action.busy} onClick={() => hide(report)}>Ocultar conteúdo</Button>
          <Button type="button" variant="ghost" disabled={action.busy} onClick={() => moderate(report.id, 'dismiss')}>Encerrar denúncia</Button>
        </div>
      </li>)}
    </ul>
    {pages.error && !pages.unavailable && <Button type="button" onClick={() => pages.load()}>Recarregar denúncias</Button>}
    {pages.nextOffset != null && <Button type="button" disabled={pages.busy} onClick={() => pages.load(pages.nextOffset)}>Ver mais denúncias</Button>}
  </div>
}
