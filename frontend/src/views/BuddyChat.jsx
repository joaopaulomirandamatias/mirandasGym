import { Fragment, useCallback, useEffect, useId, useRef, useState } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import Buddy from '../components/Buddy.jsx'
import BuddyFriendsOwner from '../components/BuddyFriendsOwner.jsx'
import Icon from '../components/Icon.jsx'
import { Button } from '../components/ui.jsx'
import { api } from '../lib/api.js'
import { fundingLabels, isFundingSource } from '../lib/buddy-funding.js'
import { progressAnalysisLink, progressAnalysisSelection } from '../lib/buddy-progress-report.js'
import { fmtDate, fmtDateRange, fmtDur } from '../lib/format.js'
import { useAppleStoreAvailable } from '../lib/apple-store.js'
import { useGooglePlayStoreAvailable } from '../lib/google-play-store.js'
import { MOBILE } from '../lib/mobile.js'
import { confirmSheet } from '../sheets.jsx'
import { useStore } from '../store/useStore.js'
import '../coach.css'

const ENDPOINT = '/api/buddy'
const SETTLED_ERRORS = new Set([
  'cancelled', 'consent-required', 'funding-changed', 'history-cleared', 'insufficient-credits', 'interrupted',
  'invalid-progress-report', 'invalid-request', 'plan-required', 'progress-report-consent-changed',
  'progress-report-consent-required', 'progress-report-plan-required', 'progress-report-unavailable',
  'provider-error', 'request-conflict', 'stale-request', 'timeout'
])
const ERROR_TEXT = {
  'buddy-off': 'O chat do Buddy está temporariamente indisponível.',
  busy: 'O Buddy está ocupado. Aguarde alguns instantes.',
  cancelled: 'A mensagem foi cancelada. Nenhum crédito foi usado.',
  'consent-changed': 'O aviso de privacidade foi atualizado. Leia a nova versão para continuar.',
  'consent-required': 'Autorize o envio de mensagens para continuar.',
  'funding-changed': 'A origem dos créditos mudou. Atualize a conversa antes de enviar.',
  'history-cleared': 'Esta resposta já foi removida do histórico.',
  'insufficient-credits': 'Seus créditos do Buddy acabaram.',
  interrupted: 'O envio foi interrompido. Nenhum crédito foi usado.',
  'invalid-personalization': 'Não foi possível salvar sua escolha de personalização.',
  'invalid-progress-report': 'Abra a Central e selecione outro período para analisar.',
  'invalid-request': 'Confira o tamanho da mensagem e tente novamente.',
  pending: 'A resposta ainda está sendo preparada. Aguarde alguns instantes e tente a mesma mensagem.',
  'personalization-changed': 'O aviso sobre o uso do progresso foi atualizado. Leia a nova versão antes de autorizar.',
  'plan-required': 'Seu plano precisa incluir o chat do Buddy.',
  'progress-report-consent-changed': 'O aviso da análise foi atualizado. Leia a nova versão antes de confirmar.',
  'progress-report-consent-required': 'Confirme o envio dos totais antes de pedir a análise.',
  'progress-report-plan-required': 'Seu plano atual precisa incluir as análises de progresso.',
  'progress-report-unavailable': 'O período está indisponível ou ainda não tem treinos sincronizados. Nenhum crédito foi usado.',
  'provider-error': 'O Buddy não conseguiu responder. Nenhum crédito foi usado.',
  'rate-limited': 'Você atingiu o limite de mensagens. Tente novamente mais tarde.',
  'request-conflict': 'O identificador desta mensagem já foi usado. Envie novamente.',
  'stale-request': 'O prazo deste envio acabou ou o relógio do aparelho está fora de sincronia.',
  'storage-error': 'O saldo e o histórico estão temporariamente indisponíveis.',
  timeout: 'O Buddy demorou para responder. Nenhum crédito foi usado.'
}

const post = (path, payload) => api(ENDPOINT + path, { method: 'POST', body: JSON.stringify(payload) })
const numberFormat = new Intl.NumberFormat('pt-BR')
const creditsText = value => `${numberFormat.format(value)} ${value === 1 ? 'crédito' : 'créditos'}`
const formatDate = new Intl.DateTimeFormat('pt-BR', { dateStyle: 'short', timeStyle: 'short' })
const feedbackOptions = [['useful', 'Sim'], ['not-useful', 'Não']]

function withBalances(account, result, source) {
  if (Array.isArray(result.fundingOptions)) {
    const primary = result.fundingOptions[0]
    return { ...account, access: !!primary, credits: primary?.credits ?? result.credits ?? account.credits,
      funding: primary?.source === 'individual' ? undefined : primary?.source,
      fundingKey: primary?.fundingKey, fundingOptions: result.fundingOptions }
  }
  const defaultSource = account.funding || 'individual'
  const options = account.fundingOptions?.map(option =>
    option.source === source && Number.isSafeInteger(result.credits) ? { ...option, credits: result.credits } : option)
  const credits = options?.find(option => option.source === defaultSource)?.credits ??
    (source === defaultSource && Number.isSafeInteger(result.credits) ? result.credits : account.credits)
  return { ...account, credits, ...(options ? { fundingOptions: options } : {}) }
}

function newRequestId() {
  if (crypto.randomUUID) return `${Date.now()}-${crypto.randomUUID()}`
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  bytes[6] = (bytes[6] & 0x0f) | 0x40
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')
  return `${Date.now()}-${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

function errorText(error, action) {
  if (error?.status === 401) return 'Entre na sua conta do BudBoost para acessar o Buddy.'
  const code = error?.data?.code
  if (Object.hasOwn(ERROR_TEXT, code)) return ERROR_TEXT[code]
  return action === 'chat'
    ? 'Não foi possível confirmar o envio. Tente novamente ou atualize a conversa.'
    : 'Não foi possível atualizar a conversa. Confira a conexão e tente novamente.'
}

function validatedAccount(account) {
  if (typeof account?.enabled !== 'boolean' || !Array.isArray(account.history)) throw new Error('invalid Buddy account')
  return account
}

function sourceLink(source) {
  if (typeof source?.url !== 'string' || typeof source.title !== 'string') return null
  try {
    const url = new URL(source.url)
    return url.protocol === 'https:' && !url.username && !url.password ? { title: source.title, url: url.href } : null
  } catch { return null }
}

const sessionsText = value => `${numberFormat.format(value)} ${value === 1 ? 'sessão' : 'sessões'}`

function AnalysisFacts({ report, onOpen }) {
  const link = progressAnalysisLink(report.period, report.from)
  if (!link) return null
  const comparison = report.comparison
  return <section className="buddy-analysis-facts" aria-label="Dados usados na análise">
    <strong>Dados usados na análise</strong>
    <p>{fmtDateRange(report.from, report.through)}</p>
    <dl>
      <div><dt>Dias ativos</dt><dd>{numberFormat.format(report.activeDays)}</dd></div>
      <div><dt>Sessões</dt><dd>{numberFormat.format(report.sessions)}</dd></div>
      <div><dt>Tempo registrado</dt><dd>{report.recordedMinutes === null ? 'Indisponível' : fmtDur(report.recordedMinutes * 60_000)}</dd></div>
    </dl>
    {comparison && <p className="small muted">
      {sessionsText(comparison.current.sessions)} de {fmtDateRange(comparison.current.from, comparison.current.to)} e{' '}
      {sessionsText(comparison.previous.sessions)} de {fmtDateRange(comparison.previous.from, comparison.previous.to)}.
    </p>}
    <Button type="button" size="sm" icon="calendar" onClick={() => onOpen(link)}>Ver período na Central</Button>
  </section>
}

function ResponseFeedback({ selected, onVote, status, disabled }) {
  const label = useId()
  return <div className="buddy-feedback">
    <span id={label} className="small muted">Esta resposta ajudou?</span>
    <div className="row buddy-feedback-actions" role="group" aria-labelledby={label} aria-busy={status?.pending || undefined}>
      {feedbackOptions.map(([rating, text]) => <Button key={rating} type="button" size="sm"
        variant={selected === rating ? 'tinted' : 'plain'} aria-pressed={selected === rating} disabled={disabled}
        onClick={() => onVote(selected === rating ? null : rating)}>{text}</Button>)}
    </div>
    {status?.pending && <span className="small muted" role="status">Salvando avaliação…</span>}
    {status?.notice && <span className="small muted" role="status">{status.notice}</span>}
    {status?.error && <span className="small" role="alert">{status.error}</span>}
  </div>
}

function Exchange({ message, onOpen, onFeedback, feedbackStatus, feedbackDisabled }) {
  const sources = (message.sources || []).map(sourceLink).filter(Boolean)
  return <Fragment>
    <div className="msg user">
      <div className="msg-t">Você</div>
      <div className="bub">{message.question}</div>
    </div>
    <div className="msg coach">
      <div className="msg-t">Buddy</div>
      <div className="bub">
        {message.answer}
        {message.progressReport && <AnalysisFacts report={message.progressReport} onOpen={onOpen} />}
        {!!sources.length && <div style={{ marginBlockStart: 10 }}>
          <strong>Referências</strong>
          <ul>{sources.map(({ title, url }) => <li key={url}>
            <a href={url} target="_blank" rel="noopener noreferrer" style={{ color: 'var(--acc-ink)' }}>{title}</a>
          </li>)}</ul>
        </div>}
      </div>
      {message.usedTrainingProgress === true && <div className="msg-t">Progresso de treino incluído no envio.</div>}
      {Number.isFinite(message.createdAt) && <time className="msg-t" dateTime={new Date(message.createdAt).toISOString()}>
        {formatDate.format(message.createdAt)}
      </time>}
      {(message.feedback === null || feedbackOptions.some(([rating]) => rating === message.feedback)) &&
        <ResponseFeedback selected={message.feedback} onVote={rating => onFeedback(message.requestId, rating)}
          status={feedbackStatus} disabled={feedbackDisabled} />}
    </div>
  </Fragment>
}

export default function BuddyChat(props) {
  const userId = useStore(s => s.user?.id)
  const server = useStore(s => s.sync?.server)
  if (!userId) return null
  return <BuddyChatForAccount key={JSON.stringify([server, userId])} {...props} userId={userId} server={server} />
}

function BuddyChatForAccount({ canManageSubscriptions = false, storeConfig, userId, server }) {
  const { state, search, key: locationKey } = useLocation()
  const nav = useNavigate()
  const canUseAppleStore = useAppleStoreAvailable(storeConfig)
  const canUseGooglePlay = useGooglePlayStoreAvailable(storeConfig)
  const id = useId()
  const [account, setAccount] = useState(null)
  const [draft, setDraft] = useState('')
  const [retry, setRetry] = useState(null)
  const [analysisAcceptance, setAnalysisAcceptance] = useState(null)
  const [selectedFunding, setSelectedFunding] = useState(() => isFundingSource(state?.fundingSource) ? state.fundingSource : '')
  const [busy, setBusy] = useState('load')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [feedbackStatus, setFeedbackStatus] = useState(null)
  const lock = useRef(null)
  const mounted = useRef(false)
  const end = useRef(null)

  const run = useCallback(async (action, work) => {
    if (!mounted.current || (lock.current && !(action === 'privacy' && lock.current.action === 'chat'))) return
    const key = { action }
    lock.current = key
    const current = () => lock.current === key
    setBusy(action)
    setError('')
    setNotice('')
    try { await work(current) }
    catch (cause) { if (current()) setError(errorText(cause, action)) }
    finally {
      if (current()) {
        lock.current = null
        setBusy('')
      }
    }
  }, [])

  const load = useCallback(pending => run('load', async current => {
    const next = validatedAccount(await api(ENDPOINT, { cache: 'no-store' }))
    if (!current()) return
    setAccount(next)
    setFeedbackStatus(null)
    if (pending && next.history.some(message => message.requestId === pending.requestId)) {
      setRetry(null)
      if (pending.progressReport) setAnalysisAcceptance(null)
      else setDraft('')
      setNotice('Resposta recuperada no histórico.')
    }
  }), [run])

  useEffect(() => {
    mounted.current = true
    void load()
    return () => { mounted.current = false; lock.current = null }
  }, [load])

  const onFeedback = (requestId, rating) => run('feedback', async current => {
    const sameSession = () => {
      const live = useStore.getState()
      return current() && live.user?.id === userId && live.sync?.server === server
    }
    if (!sameSession()) return
    setFeedbackStatus({ requestId, pending: true })
    try {
      const result = await api(ENDPOINT + '/feedback', { method: 'PUT', timeout: 10_000, body: JSON.stringify({ requestId, rating }) })
      if (!sameSession()) return
      if (result?.requestId !== requestId || result.rating !== rating) throw new Error('Invalid Buddy feedback')
      setAccount(previous => ({ ...previous, history: previous.history.map(message => message.requestId === requestId
        ? { ...message, feedback: rating } : message) }))
      setFeedbackStatus({ requestId, notice: rating === null ? 'Avaliação retirada.' : 'Avaliação salva.' })
    } catch (cause) {
      if (!sameSession()) return
      const error = cause?.status === 404 ? 'Esta resposta já não pode ser avaliada.' : 'Não foi possível salvar a avaliação. Tente novamente.'
      setFeedbackStatus({ requestId, error })
    }
  })

  const onConsent = accepted => run('privacy', async current => {
    try {
      const payload = accepted ? { accepted, version: account.disclosure.version } : { accepted }
      const next = validatedAccount(await post('/consent', payload))
      if (!current()) return
      setAccount(next)
      if (!accepted) {
        setRetry(null)
        setDraft('')
        setAnalysisAcceptance(null)
        setNotice('Permissão revogada. Você ainda pode apagar o histórico.')
      }
    } catch (cause) {
      if (current() && cause?.data?.code === 'consent-changed' && cause.data.disclosure) {
        setAccount(previous => ({ ...previous, consent: false, disclosure: cause.data.disclosure,
          ...(previous.personalization ? { personalization: { ...previous.personalization, enabled: false } } : {}) }))
      }
      throw cause
    }
  })

  const onPersonalization = accepted => run('privacy', async current => {
    try {
      const payload = accepted ? { accepted, version: account.personalization.disclosure.version } : { accepted }
      const next = validatedAccount(await post('/personalization', payload))
      if (!current()) return
      setAccount(next)
      if (retry && next.history.some(message => message.requestId === retry.requestId)) {
        setRetry(null)
        if (retry.progressReport) setAnalysisAcceptance(null)
        else setDraft('')
      }
      setNotice(accepted ? 'Uso do progresso ativado.' : 'Uso do progresso desativado para as próximas mensagens.')
    } catch (cause) {
      if (current() && cause?.data?.code === 'personalization-changed' && cause.data.disclosure) {
        setAccount(previous => ({ ...previous, personalization: { enabled: false, disclosure: cause.data.disclosure } }))
      }
      if (current() && cause?.data?.code === 'consent-required') {
        setAccount(previous => ({ ...previous, consent: false, personalization: { ...previous.personalization, enabled: false } }))
      }
      throw cause
    }
  })

  const deleteHistory = () => confirmSheet({
    danger: true,
    title: 'Apagar histórico do Buddy?',
    message: 'As perguntas, respostas e avaliações serão removidas da sua conta em todos os dispositivos.',
    confirmText: 'Apagar histórico',
    cancelText: 'Cancelar',
    onConfirm: () => run('privacy', async current => {
      const next = validatedAccount(await api(ENDPOINT + '/history', { method: 'DELETE' }))
      if (!current()) return
      setAccount(next)
      setFeedbackStatus(null)
      setRetry(null)
      setDraft('')
      setAnalysisAcceptance(null)
      setNotice('Histórico apagado.')
    })
  })

  const leaveFriends = () => confirmSheet({
    title: 'Sair do grupo de amigos?',
    message: 'Você deixará de usar o saldo compartilhado. Seu histórico do Buddy fica na sua conta. O administrador pode adicionar você novamente.',
    confirmText: 'Sair do grupo',
    cancelText: 'Continuar no grupo',
    onConfirm: () => run('privacy', async current => {
      const next = validatedAccount(await post('/friends/leave', { fundingKey: groupFunding.fundingKey }))
      if (!current()) return
      setAccount(next)
      setSelectedFunding('')
      setNotice('Você saiu do grupo de amigos.')
    })
  })

  const fundingOptions = account?.fundingOptions || (account?.access ? [{ source: account.funding || 'individual',
    credits: account.credits, fundingKey: account.fundingKey, expiresAt: account.expiresAt }] : [])
  const activeFunding = fundingOptions.find(option => option.source === selectedFunding) || fundingOptions[0]
  const groupFunding = fundingOptions.find(option => option.source === 'group')
  const individualFunding = fundingOptions.find(option => option.source === 'individual')
  const topupSources = Array.isArray(account?.topupSources) ? account.topupSources.filter(isFundingSource)
    : account?.topups?.canBuy ? ['individual'] : []
  const topupSource = topupSources.includes(activeFunding?.source) ? activeFunding.source : null
  const topupInReview = account?.topupReviewPending === true
  const canBuyTopup = topupSources.length > 0
  const canOpenTopups = canBuyTopup || topupInReview || account?.topupOrderAvailable === true
  const topupsLabel = topupInReview ? 'Consultar recargas em análise'
    : topupSource ? 'Recargas de teste'
    : canBuyTopup ? 'Escolher saldo para recarregar' : 'Consultar recargas'
  const balances = activeFunding && [activeFunding.monthlyCredits, activeFunding.extraCredits]
  const showBalances = activeFunding?.source !== 'individual' && balances?.every(value => Number.isSafeInteger(value) && value >= 0) &&
    balances[0] + balances[1] === activeFunding.credits
  const canStart = account?.access && activeFunding?.credits >= account.price
  const canCompose = account?.enabled && account.consent && (canStart || retry)
  const analysisSelection = progressAnalysisSelection(search)
  const retryAnalysis = retry?.progressReport
  const analysis = retryAnalysis || analysisSelection
  const analysisDisclosure = account?.progressAnalysis?.disclosure
  const analysisAvailable = analysisDisclosure?.text && Number.isSafeInteger(analysisDisclosure.version)
  const analysisKey = analysisSelection && `${locationKey}:${search}:${analysisDisclosure?.version}:${activeFunding?.source}:${account?.price}`
  const acceptedAnalysis = analysisKey !== null && analysisAcceptance === analysisKey
  const send = payload => run('chat', async current => {
    const request = retry || {
      requestId: newRequestId(), ...payload, funding: activeFunding.source,
      ...(activeFunding.fundingKey ? { fundingKey: activeFunding.fundingKey } : {}),
    }
    setRetry(request)
    try {
      const result = await post('/chat', request)
      if (!current()) return
      if (result?.message?.requestId !== request.requestId) throw new Error('invalid Buddy reply')
      setAccount(previous => ({
        ...withBalances(previous, result, request.funding),
        history: [...previous.history.filter(message => message.requestId !== request.requestId), result.message]
          .sort((a, b) => a.createdAt - b.createdAt).slice(-(previous.limits?.history || 50))
      }))
      setRetry(null)
      if (request.progressReport) setAnalysisAcceptance(null)
      else setDraft('')
      setNotice(request.progressReport ? 'Nova análise do Buddy.' : 'Nova resposta do Buddy.')
      requestAnimationFrame(() => end.current?.scrollIntoView?.({ block: 'nearest' }))
    } catch (cause) {
      if (!current()) return
      const code = cause?.data?.code
      const settled = SETTLED_ERRORS.has(code) || (!retry && (code === 'buddy-off' || cause?.status === 401))
      // API transport timeouts have no server code and can arrive after the debit. Reuse this
      // exact request ID and payload until the server reports a definitive response.
      setRetry(settled ? null : request)
      if (settled && request.progressReport) setAnalysisAcceptance(null)
      if (Number.isSafeInteger(cause?.data?.credits) || Array.isArray(cause?.data?.fundingOptions)) {
        setAccount(previous => withBalances(previous, cause.data, request.funding))
      }
      if (code === 'consent-required') setAccount(previous => ({ ...previous, consent: false,
        ...(previous.personalization ? { personalization: { ...previous.personalization, enabled: false } } : {}) }))
      if (code === 'plan-required') setAccount(previous => ({ ...previous, access: false }))
      if (code === 'progress-report-plan-required') setAccount(previous => ({ ...previous, progressAnalysis: undefined }))
      if (code === 'buddy-off') setAccount(previous => ({ ...previous, enabled: false }))
      if (code === 'progress-report-consent-changed' && cause.data.disclosure) {
        setAccount(previous => ({ ...previous, progressAnalysis: { disclosure: cause.data.disclosure } }))
      }
      throw cause
    }
  })
  const sendMessage = event => {
    event.preventDefault()
    if (canCompose && !retryAnalysis && draft.trim()) void send({ question: draft.trim() })
  }
  const sendAnalysis = event => {
    event.preventDefault()
    if (!account?.enabled || !account.consent) return
    if (retryAnalysis) void send()
    else if (!retry && canStart && analysisAvailable && acceptedAnalysis) {
      void send({ progressReport: { ...analysisSelection, accepted: true, version: analysisDisclosure.version } })
    }
  }

  const offline = account && !account.enabled
  const disclosure = account?.disclosure
  const personalization = account?.personalization
  const progressDisclosure = personalization?.disclosure
  const canGrantProgress = account?.enabled && account.access && progressDisclosure?.text && Number.isInteger(progressDisclosure.version)
  const canGrant = account?.enabled && account.access && !account.consent && disclosure?.text && Number.isInteger(disclosure.version)
  const showPrivacy = account && (account.consent || account.history.length > 0 || retry)
  const privacyLocked = !!busy && busy !== 'chat'
  const charLimit = account?.limits?.questionChars || 1400

  return <div className="narrow">
    <header className="hdr">
      <button type="button" className="iconbtn" data-back="/home" aria-label="Voltar para o início" onClick={() => nav('/home')}>
        <Icon name="chevronLeft" />
      </button>
      <h1>Converse com o Buddy</h1>
    </header>
    <Buddy compact />
    {!account && (busy ? <p role="status" className="muted">Carregando conversa…</p> :
      <Button type="button" onClick={() => load()}>Tentar novamente</Button>)}
    {account && <section className="card" aria-label="Plano e créditos">
      <div className="row between" style={{ flexWrap: 'wrap', gap: 8 }}>
        <div><strong>{creditsText(activeFunding?.credits ?? account.credits)}</strong> <span className="small muted">disponíveis</span></div>
        <Button type="button" variant="plain" size="sm" disabled={!!busy} onClick={() => load(retry)}>Atualizar conversa</Button>
      </div>
      {offline ? <p className="small muted">O chat do Buddy está temporariamente indisponível.</p> :
        !account.access ? <p className="small muted">Seu plano atual não inclui acesso ao chat.</p> :
          <p className="small muted">{fundingLabels[activeFunding?.source] || 'Plano Buddy ativo'}. Cada resposta usa {creditsText(account.price)}.</p>}
      {fundingOptions.length > 1 && <label className="small">
        Usar créditos de
        <select className="field" value={activeFunding?.source} disabled={!!busy || !!retry}
          onChange={event => setSelectedFunding(event.target.value)}>
          {fundingOptions.map(option => <option key={option.source} value={option.source}>
            {fundingLabels[option.source]} · {creditsText(option.credits)}
          </option>)}
        </select>
      </label>}
      {account.enabled && account.access && !canStart && <p className="small muted">
        {fundingOptions.length > 1 ? 'Os créditos desta origem acabaram.' : 'Seus créditos acabaram.'}
      </p>}
      {groupFunding && <div className="small">
        <p>O ciclo atual do grupo vai até {formatDate.format(groupFunding.expiresAt)}. O responsável pode gerenciar cotas e remover participantes. O administrador do BudBoost inclui contas e pode encerrar o grupo. Só você vê a sua conversa.</p>
        <Button type="button" variant="plain" size="sm" disabled={privacyLocked} onClick={leaveFriends}>Sair do grupo</Button>
      </div>}
      {showBalances && <p className="small muted">
        {creditsText(activeFunding.monthlyCredits)} da franquia mensal · {creditsText(activeFunding.extraCredits)} de recargas avulsas.
      </p>}
      {account.topups && activeFunding?.source === 'individual' && (account.topups.available > 0 || topupSources.includes('individual')) && <p className="small muted">
        {creditsText(account.topups.available)} no saldo de recargas individuais.
      </p>}
      {account.topups?.available > 0 && !individualFunding && <p className="small muted">
        {creditsText(account.topups.available)} de recargas individuais guardados até sua conta individual voltar a ter acesso ao Buddy.
      </p>}
    </section>}
    {!MOBILE && (canManageSubscriptions || canOpenTopups) && <div className="row" style={{ flexWrap: 'wrap', gap: 8 }}>
      {canManageSubscriptions && <Button type="button" onClick={() => nav('/buddy/subscriptions')}>Assinaturas de teste</Button>}
      {canOpenTopups && <Button type="button" onClick={() => nav('/buddy/credits' + (topupSource && !topupInReview ? `?saldo=${topupSource}` : ''))}>
        {topupsLabel}
      </Button>}
    </div>}
    {canUseGooglePlay && <Button type="button" icon="plus" onClick={() => nav('/buddy/google-play')}>Recargas pelo Google Play</Button>}
    {canUseAppleStore && <Button type="button" icon="plus" onClick={() => nav('/buddy/apple-store')}>Recargas pela App Store</Button>}
    {account?.friendGroupOwner && <BuddyFriendsOwner onChanged={() => load(retry)} />}
    {canGrant && <section className="card" aria-labelledby={`${id}-privacy`}>
      <h2 id={`${id}-privacy`}>Privacidade da conversa</h2>
      <p className="small">{disclosure.text}</p>
      <Button type="button" variant="primary" icon="lock" disabled={!!busy} onClick={() => onConsent(true)}>Aceito e quero conversar</Button>
    </section>}
    {analysis && account?.enabled && account.access && (analysisAvailable || retryAnalysis) &&
      <form className="card buddy-analysis-card" aria-labelledby={`${id}-analysis`} onSubmit={sendAnalysis}>
        <h2 id={`${id}-analysis`}>Entender meu progresso</h2>
        <p><strong>{analysis.period === 'week' ? 'Semana de' : 'Mês iniciado em'} {fmtDate(analysis.start, false, true)}</strong></p>
        <p className="small muted">{retryAnalysis ? 'Confirme o resultado do envio. A mesma análise só usa créditos uma vez.'
          : <><strong>{creditsText(account.price)}</strong> · {fundingLabels[activeFunding?.source] || 'Saldo do Buddy'}</>}</p>
        {!retryAnalysis && <p className="small">{analysisDisclosure.text}</p>}
        {!account.consent && <p className="small muted">Autorize a conversa para continuar.</p>}
        {account.consent && !retryAnalysis && <label className="buddy-analysis-confirm">
          <input type="checkbox" checked={acceptedAnalysis} disabled={!!busy || !!retry || !canStart}
            onChange={event => setAnalysisAcceptance(event.target.checked ? analysisKey : null)} />
          <span>Autorizo o envio dos dados desta análise à {analysisDisclosure.provider || 'OpenAI'}.</span>
        </label>}
        <Button type="submit" variant="primary" icon="sparkles" disabled={!!busy || !account.consent ||
          (!retryAnalysis && (!canStart || !!retry || !acceptedAnalysis))}>
          {busy === 'chat' && retryAnalysis ? 'Enviando…' : retryAnalysis ? 'Tentar a mesma análise' : 'Enviar análise'}
        </Button>
      </form>}
    {account?.consent && (personalization?.enabled || canGrantProgress) && <section className="card" aria-labelledby={`${id}-progress`}>
      <h2 id={`${id}-progress`}>Personalizar com meu progresso</h2>
      <p className="small">{progressDisclosure?.text}</p>
      {personalization.enabled
        ? <Button type="button" variant="plain" icon="lock" disabled={privacyLocked || (busy === 'chat' && Boolean(retryAnalysis))}
          onClick={() => onPersonalization(false)}>Desativar uso do progresso</Button>
        : <Button type="button" icon="lock" disabled={!!busy} onClick={() => onPersonalization(true)}>Autorizar uso do progresso</Button>}
    </section>}
    {account?.history.length > 0 && <section aria-label="Histórico da conversa" style={{ marginBlockEnd: 16 }}>
      <div className="msgs" role="log" aria-label="Mensagens">
        {account.history.map(message => <Exchange key={message.requestId} message={message} onOpen={nav} onFeedback={onFeedback}
          feedbackStatus={feedbackStatus?.requestId === message.requestId ? feedbackStatus : null} feedbackDisabled={!!busy} />)}
      </div>
      <div ref={end} />
    </section>}
    {canCompose && !retryAnalysis && <form className="card" onSubmit={sendMessage}>
      <label htmlFor={`${id}-question`}>Sua mensagem</label>
      <textarea id={`${id}-question`} className="field area" rows={3} value={draft} maxLength={charLimit}
        placeholder="O que você quer saber sobre treino?" readOnly={busy === 'chat' || !!retry}
        onChange={event => setDraft(event.target.value)} style={{ marginBlock: '8px 4px', boxSizing: 'border-box' }} />
      <p className="small muted" style={{ marginBlock: '0 8px' }}>{draft.length}/{charLimit}</p>
      <Button type="submit" variant="primary" icon="arrowUp" disabled={!!busy || !draft.trim()}>
        {busy === 'chat' ? 'Enviando…' : retry ? 'Tentar a mesma mensagem' : 'Enviar mensagem'}
      </Button>
    </form>}
    {busy === 'chat' && <p className="small muted" role="status">Buddy está preparando a resposta.</p>}
    {notice && <p className="small" role="status">{notice}</p>}
    {error && <p role="alert" className="card">{error}</p>}
    {showPrivacy && <section className="card" aria-label="Gerenciar privacidade e histórico">
      {account.consent && <Button type="button" icon="lock" disabled={privacyLocked} onClick={() => onConsent(false)}>Revogar permissão</Button>}
      {(account.history.length > 0 || retry) && <Button type="button" variant="danger" icon="trash" disabled={privacyLocked}
        onClick={deleteHistory}>Apagar histórico</Button>}
    </section>}
  </div>
}
