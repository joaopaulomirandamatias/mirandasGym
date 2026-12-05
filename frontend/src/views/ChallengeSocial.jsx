import { useEffect, useId, useRef, useState } from 'react'
import { api } from '../lib/api.js'
import { Button, TextArea } from '../components/ui.jsx'
import { publishWithRules } from '../components/CommunityRules.jsx'
import { confirmSheet } from '../sheets.jsx'

const root = '/api/challenges'
const url = (route, params) => root + route + (params ? '?' + new URLSearchParams(params) : '')
const send = (route, body) => api(url(route), { method: 'POST', body: JSON.stringify(body) })
const nameOf = user => user?.name || 'Participante'
const reasons = {
  abuse: 'Ofensa ou assédio',
  explicit: 'Conteúdo sexual ou impróprio',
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
        if (onUnavailable && [401, 403, 404].includes(error?.status)) onUnavailable(error)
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
        return { items: [...items.values()], nextOffset: result.nextOffset, loaded: true, busy: false, error: '', unavailable: false,
          followingConversation: result.followingConversation }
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
  const excludeBranch = id => setPage(old => ({ ...old, items: old.items.filter(item => item.id !== id && item.parentId !== id) }))
  const setFollowingConversation = followingConversation => setPage(old => ({ ...old, followingConversation }))
  return { ...page, load, include, excludeBranch, setFollowingConversation }
}

function ReportButton({ identity, commentId, reply = false, memberName, onUnavailable }) {
  const [open, setOpen] = useState(false)
  const [confirmation, setConfirmation] = useState('')
  const id = useId()
  const action = useSocialAction(onUnavailable)
  const label = memberName ? 'Denunciar participante' : reply ? 'Denunciar resposta' : commentId ? 'Denunciar comentário' : 'Denunciar check-in'
  const submit = event => {
    event.preventDefault()
    const fields = new FormData(event.currentTarget)
    const reason = fields.get('reason')
    const toTeam = fields.has('toTeam')
    action.run(() => send('/report', {
      ...identity, ...(commentId ? { commentId } : {}), reason, ...(toTeam ? { toTeam: true } : {}),
    }), result => {
      setOpen(false)
      setConfirmation(result?.destination === 'team' ? 'Denúncia enviada à equipe BudBoost.' : 'Denúncia enviada.')
    })
  }
  if (confirmation) return <span className="small muted" role="status">{confirmation}</span>
  return <div className="challenge-report-control">
    <Button type="button" variant="ghost" icon="flag" aria-expanded={open} aria-controls={open ? id : undefined}
      aria-label={memberName ? `Denunciar participante ${memberName}` : undefined}
      onClick={() => setOpen(v => !v)}>{label}</Button>
    {open && <form id={id} className="challenge-report-form" onSubmit={submit}>
      <label className="intg-field"><span className="intg-label">Motivo da denúncia</span>
        <select className="field" name="reason" defaultValue="" required disabled={action.busy}>
          <option value="" disabled>Selecione um motivo</option>
          {Object.entries(reasons).map(([value, text]) => <option key={value} value={value}>{text}</option>)}
        </select>
      </label>
      {memberName ? <p className="small muted">A equipe BudBoost recebe a denúncia sobre {memberName}.</p> : <>
        <label className="challenge-report-destination">
          <input type="checkbox" name="toTeam" disabled={action.busy} />
          <span>Encaminhar à equipe BudBoost</span>
        </label>
        <p className="small muted">Denúncias sobre quem organiza vão direto para a equipe.</p>
      </>}
      <Button type="submit" variant="tinted" disabled={action.busy}>{action.busy ? 'Enviando…' : 'Enviar denúncia'}</Button>
      <Problem>{action.error}</Problem>
    </form>}
  </div>
}

function CommentComposer({ id, draft, setDraft, submit, busy, reply = false, cancel }) {
  return <form id={id} className="challenge-comment-form" onSubmit={submit}>
    <label className="intg-field">
      <span className="intg-label">{reply ? 'Escreva uma resposta' : 'Escreva um comentário'}</span>
      <TextArea name="text" rows={2} value={draft} onChange={event => setDraft(event.target.value)} required
        maxLength={280} disabled={busy} autoFocus={reply} />
    </label>
    <div className="challenge-social-actions">
      <Button type="submit" variant="tinted" disabled={busy || !draft.trim()}>{reply ? 'Publicar resposta' : 'Comentar'}</Button>
      {cancel && <Button type="button" variant="ghost" disabled={busy} onClick={cancel}>Cancelar resposta</Button>}
    </div>
  </form>
}

const requestId = () => globalThis.crypto.randomUUID?.() || Array.from(globalThis.crypto.getRandomValues(new Uint8Array(16)),
  byte => byte.toString(16).padStart(2, '0')).join('')

function Comments({ identity, userId, updateCount, hideSocial }) {
  const pages = useSocialPages('/comments', identity, 'comments')
  const [draft, setDraft] = useState('')
  const [reply, setReply] = useState(null)
  const [notice, setNotice] = useState('')
  const replyFormId = useId()
  const attempts = useRef(new Map())
  const action = useSocialAction(error => {
    if (error?.status === 404 && error.data?.code === 'challenge-comment-parent') {
      setReply(null)
      setNotice('Este comentário não está mais disponível.')
      pages.load()
    } else hideSocial?.()
  })
  const sendComment = (event, parentId = null) => {
    event.preventDefault()
    const text = (parentId ? reply?.draft : draft)?.trim()
    if (!text) return
    let attempt = attempts.current.get(parentId)
    if (attempt?.text !== text) {
      attempt = { text, requestId: requestId(), ...(parentId ? { parentId } : {}) }
      attempts.current.set(parentId, attempt)
    }
    setNotice('')
    action.run(() => publishWithRules(() => send('/comment', { ...identity, ...attempt })), result => {
      const pending = result?.moderation === 'pending'
      if (!pending && !result?.comment) return
      if (!pending) {
        updateCount(result.commentCount, pages.items.some(item => item.id === result.comment.id) ? 0 : 1)
        pages.include(result.comment)
      }
      if (parentId) setReply(null)
      else setDraft('')
      attempts.current.delete(parentId)
      setNotice(pending ? (parentId ? 'Resposta enviada para análise.' : 'Comentário enviado para análise.')
        : (parentId ? 'Resposta publicada.' : 'Comentário publicado.'))
    })
  }
  const remove = comment => confirmSheet({
    title: comment.parentId ? 'Apagar sua resposta?' : 'Apagar seu comentário?',
    message: comment.parentId ? 'A resposta será removida do check-in.' : 'O comentário e as respostas serão removidos do check-in.',
    confirmText: comment.parentId ? 'Apagar resposta' : 'Apagar comentário', cancelText: 'Cancelar', danger: true,
    onConfirm: () => action.run(() => api(url('/comment', { ...identity, commentId: comment.id }), { method: 'DELETE' }), result => {
      updateCount(result?.commentCount, -pages.items.filter(item => item.id === comment.id || item.parentId === comment.id).length)
      pages.excludeBranch(comment.id)
      if (reply?.id === comment.id) setReply(null)
      pages.load()
      setNotice(comment.parentId ? 'Resposta apagada.' : 'Comentário apagado.')
    }),
  })
  const toggleFollowing = () => action.run(async () => {
    const result = await api(url('/conversation'), { method: 'PATCH', body: JSON.stringify({
      ...identity, following: !pages.followingConversation
    }) })
    if (typeof result?.followingConversation !== 'boolean') throw new Error('Invalid conversation subscription')
    return result.followingConversation
  }, following => {
    pages.setFollowingConversation(following)
    setNotice(following ? 'Você está acompanhando esta conversa.' : 'Você deixou de acompanhar esta conversa.')
  })
  useEffect(() => { if (pages.unavailable) hideSocial?.() }, [pages.unavailable])
  if (pages.unavailable) return null
  const sorted = [...pages.items].sort((a, b) => a.createdAt - b.createdAt)
  const roots = sorted.filter(comment => !comment.parentId)
  const busy = action.busy || pages.busy
  const renderComment = (comment, answers = []) => {
    const own = comment.user?.id === userId
    const replyOpen = reply?.id === comment.id
    return <li key={comment.id} className="challenge-comment">
      <strong>{own ? 'Você' : nameOf(comment.user)}</strong>
      <p>{comment.text}</p>
      <div className="challenge-social-actions">
        {!comment.parentId && <Button type="button" variant="ghost" disabled={busy} aria-expanded={replyOpen}
          aria-controls={replyOpen ? replyFormId : undefined} onClick={() => setReply(replyOpen ? null : { id: comment.id, draft: '' })}>Responder</Button>}
        {own
          ? <Button type="button" variant="ghost" disabled={busy} onClick={() => remove(comment)}>{comment.parentId ? 'Apagar resposta' : 'Apagar comentário'}</Button>
          : <ReportButton identity={identity} commentId={comment.id} reply={!!comment.parentId} onUnavailable={hideSocial} />}
      </div>
      {answers.length > 0 && <ul className="challenge-social-list" aria-label="Respostas" style={{ marginInlineStart: 12 }}>
        {answers.map(answer => renderComment(answer))}
      </ul>}
      {replyOpen && <CommentComposer id={replyFormId} reply draft={reply.draft} busy={busy}
        setDraft={value => setReply({ id: comment.id, draft: value })} submit={event => sendComment(event, comment.id)} cancel={() => setReply(null)} />}
      {replyOpen && <Problem>{action.error}</Problem>}
    </li>
  }
  return <div className="challenge-comments">
    {typeof pages.followingConversation === 'boolean' && <Button type="button" icon="bell" variant="ghost" disabled={busy} onClick={toggleFollowing}>
      {pages.followingConversation ? 'Deixar de acompanhar conversa' : 'Acompanhar conversa'}
    </Button>}
    {notice && <p className="small muted" role="status">{notice}</p>}
    {pages.busy && <p className="small muted" role="status">Carregando comentários…</p>}
    <Problem>{pages.error}</Problem>
    {pages.error && <Button type="button" onClick={() => pages.load()}>Recarregar comentários</Button>}
    {pages.loaded && !roots.length && !pages.busy && <p className="small muted">Nenhum comentário neste check-in.</p>}
    {roots.length > 0 && <ul className="challenge-social-list">
      {roots.map(comment => renderComment(comment, sorted.filter(answer => answer.parentId === comment.id)))}
    </ul>}
    {pages.nextOffset != null && <Button type="button" disabled={busy} onClick={() => pages.load(pages.nextOffset)}>
      Ver mais comentários
    </Button>}
    {pages.loaded && <CommentComposer draft={draft} setDraft={setDraft} submit={sendComment} busy={busy} />}
    {action.busy && <p className="small muted" role="status">Salvando alterações…</p>}
    {!roots.some(comment => comment.id === reply?.id) && <Problem>{action.error}</Problem>}
  </div>
}

export function CheckinSocial({ identity, value, reactionUpdate, onReaction, userId, own, onUnavailable, initialCommentsOpen = false, debut = false }) {
  const action = useSocialAction(onUnavailable)
  const [social, setSocial] = useState(() => ({ ...value, ...reactionUpdate }))
  const [open, setOpen] = useState(initialCommentsOpen)
  const commentsId = useId()
  useEffect(() => { setSocial(value) }, [value])
  useEffect(() => { if (reactionUpdate) setSocial(current => ({ ...current, ...reactionUpdate })) }, [reactionUpdate, value])
  const react = reaction => action.run(() => send('/reaction', { ...identity,
    reaction: social.myReaction === reaction ? null : reaction,
  }), result => {
    if (!result?.social) return
    setSocial(result.social)
    onReaction?.(identity.checkinId, result.social)
  })
  const updateCount = (total, difference) => setSocial(current => ({ ...current,
    commentCount: Number.isSafeInteger(total) && total >= 0 ? total : Math.max(0, current.commentCount + difference) }))
  return <div className="challenge-social">
    <div className="challenge-social-actions" role="group" aria-label="Interações deste check-in">
      {reactions.map(({ id, label, icon }) => <Button type="button" key={id} icon={icon}
        variant={social.myReaction === id ? 'tinted' : 'ghost'} aria-pressed={social.myReaction === id}
        disabled={action.busy} onClick={() => react(id)}>
        {id === 'cheer' && debut && !own ? 'Boa estreia!' : label} <span className="challenge-reaction-count">{number.format(social.reactionCounts[id] || 0)}</span>
      </Button>)}
      <Button type="button" variant="ghost" icon="chat" aria-expanded={open} aria-controls={open ? commentsId : undefined}
        onClick={() => setOpen(v => !v)}>
        {number.format(social.commentCount)} {social.commentCount === 1 ? 'comentário' : 'comentários'}
      </Button>
      {!own && <ReportButton identity={identity} onUnavailable={onUnavailable} />}
    </div>
    <Problem>{action.error}</Problem>
    {open && <div id={commentsId}><Comments identity={identity} userId={userId} updateCount={updateCount} hideSocial={onUnavailable} /></div>}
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
            <ReportButton identity={{ id: challengeId, targetUserId: peer.id }} memberName={name} />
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
    message: report.commentId ? 'O comentário e as respostas vinculadas sairão da conversa do grupo.' : 'A foto e as interações deste check-in saem do feed do grupo.',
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
