import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { Button, Row, Section, TextArea, TextField } from '../components/ui.jsx'
import Icon from '../components/Icon.jsx'
import { CommunityRulesButton, publishWithRules } from '../components/CommunityRules.jsx'
import { api, apiBlob, appBase, remoteAuth } from '../lib/api.js'
import { budboostAppLink, challengeInvitePath } from '../lib/budboost-app-links.js'
import { BUDBOOST_ORIGIN } from '../lib/brand.js'
import { effortLabel, effortLabels } from '../lib/challenge-effort.js'
import { prepareChallengePhoto } from '../lib/challenge-photo.js'
import { copyText } from '../lib/clipboard.js'
import { todayISO } from '../lib/format.js'
import { timestampOf } from '../lib/history.js'
import { confirmSheet } from '../sheets.jsx'
import { useStore } from '../store/useStore.js'
import { ChallengeCalendar, ChallengeGroupStats, ChallengeHero, ChallengeRanking } from './ChallengeOverview.jsx'
import { ChallengePeople, ChallengeReports, CheckinSocial } from './ChallengeSocial.jsx'
import ChallengeAchievementWall from './ChallengeAchievementWall.jsx'
import ChallengeAlerts from './ChallengeAlerts.jsx'
import ChallengePair from './ChallengePair.jsx'
import ChallengeWeekly, { ChallengeDebut, challengeWeekOf, validChallengeWeek } from './ChallengeWeekly.jsx'

const BASE = '/api/challenges'
const checkinAudienceHint = 'Depois da aprovação, quem segue você ou recebe novidades da turma pode receber um aviso sobre o check-in compartilhado.'
const PAGE = '/desafios'
const PHASE = { upcoming: 'Agendado', open: 'Em andamento', ended: 'Encerrado' }
const STATUS = { pending: 'Aguardando validação', approved: 'Aprovado', rejected: 'Rejeitado' }
const pending = { loading: true }
const DAY_MS = 86400000
const goalNumber = new Intl.NumberFormat('pt-BR')
const feedDate = new Intl.DateTimeFormat('pt-BR', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' })
const challengeSections = [
  { id: 'feed', label: 'Atividade', icon: 'chartLine' },
  { id: 'alerts', label: 'Avisos', icon: 'bell', feature: 'activityAlerts' },
  { id: 'ranking', label: 'Ranking', icon: 'trophy' },
  { id: 'progress', label: 'Meu progresso', icon: 'calendar' },
  { id: 'pair', label: 'Dupla', icon: 'personCircle', feature: 'pairsEnabled' },
  { id: 'rules', label: 'Detalhes', icon: 'flag' },
]
const sectionParam = { feed: 'atividade', ranking: 'ranking', progress: 'progresso', rules: 'detalhes', alerts: 'avisos', pair: 'dupla' }
const sectionAvailable = (item, current) => !item.feature || current?.[item.feature] === true
const dateLabel = date => date.split('-').reverse().join('/')
const daysInPeriod = ({ startDate, endDate }) => (Date.parse(endDate) - Date.parse(startDate)) / DAY_MS + 1
const validDaysLabel = days => days === 1 ? '1 dia válido' : `${goalNumber.format(days)} dias válidos`
const person = user => user?.name || 'Participante'
const members = n => n === 1 ? '1 participante' : `${n} participantes`
const points = n => n === 1 ? '1 ponto' : `${n} pontos`
const path = (route, params) => BASE + route + (params ? '?' + new URLSearchParams(params) : '')
const post = (route, body) => api(path(route), { method: 'POST', body: JSON.stringify(body) })
const message = (error, fallback) => error?.status > 0 && error.message ? error.message : fallback

function useRequest(route, revision = 0, code) {
  const [result, setResult] = useState(null)
  useEffect(() => {
    if (!route) return
    let active = true
    const request = code === undefined ? api(route) : post('/preview', { code })
    const save = values => { if (active) setResult({ route, revision, code, ...values }) }
    request.then(data => save({ data }), error => save({ error }))
    return () => { active = false }
  }, [route, revision, code])
  if (!route) return {}
  return result?.route === route && result.revision === revision && result.code === code ? result : pending
}

function useChallengeOpenReceipt(params, setParams, userId) {
  const ready = useStore(s => s.ready && !s.sync?.auth && !s.sync?.offline)
  const handled = useRef(null)
  const lastPosted = useRef(null)
  useEffect(() => {
    if (!ready || !params.has('recibo') || handled.current === params) return
    const state = useStore.getState()
    if (state.user?.id !== userId || !state.ready || state.sync?.auth || state.sync?.offline) return

    const [receipt, duplicate] = params.getAll('recibo')
    const id = params.get('id')
    handled.current = params
    const clean = new URLSearchParams(params)
    clean.delete('recibo')
    setParams(clean, { replace: true })

    if (params.has('convite') || duplicate !== undefined || lastPosted.current === receipt ||
        !/^[A-Za-z0-9_-]{1,80}$/.test(id ?? '') || !/^[A-Za-z0-9_-]{22,64}$/.test(receipt)) return
    // Web Push opens within the browser's own app scope and the server verifies the member.
    if (state.sync?.server !== location.origin + appBase().replace(/\/$/, '') || remoteAuth()) return
    lastPosted.current = receipt
    api(path('/alerts/open'), { method: 'POST', redirect: 'error', body: JSON.stringify({ id, receipt }) }).catch(() => {})
  }, [params, ready, setParams, userId])
}

function useAction() {
  const active = useRef(false)
  const running = useRef(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => {
    active.current = true
    return () => { active.current = false }
  }, [])
  const run = async (request, done) => {
    if (!active.current || running.current) return
    running.current = true
    setBusy(true)
    setError('')
    try {
      const result = await request()
      if (active.current) done(result)
    } catch (error) {
      if (active.current) setError(error?.message || 'Não foi possível concluir esta ação. Tente novamente.')
    } finally {
      running.current = false
      if (active.current) setBusy(false)
    }
  }
  return { run, busy, error }
}

function Problem({ children }) {
  return children ? <p className="intg-problem" role="alert">{children}</p> : null
}

function Field({ label, children }) {
  return <label className="intg-field"><span className="intg-label">{label}</span>{children}</label>
}

function ChallengeRules({ challenge }) {
  return <>
    <p className="intg-lead">{dateLabel(challenge.startDate)} a {dateLabel(challenge.endDate)} · {challenge.timeZone}</p>
    <p>Organização · {person(challenge.organizer)}</p>
    <h3 className="sec">Regulamento</h3>
    <p style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{challenge.rules}</p>
  </>
}

function InvitePreview({ code, open }) {
  const [attempt, setAttempt] = useState(0)
  const { data, loading, error } = useRequest(path('/preview'), attempt, code)
  const join = useAction()
  return <section className="card" aria-labelledby="challenge-preview-title">
    <h2 id="challenge-preview-title">Convite para um desafio privado</h2>
    {loading && <p role="status">Carregando o convite…</p>}
    <Problem>{error && message(error, 'Não foi possível abrir o convite.')}</Problem>
    {error && error.code !== 'invite-invalid' && <Button type="button" onClick={() => setAttempt(n => n + 1)}>Tentar novamente</Button>}
    {data && <>
      <h3>{data.challenge.title}</h3>
      <ChallengeRules challenge={data.challenge} />
      {data.challenge.teamCount && <p className="intg-lead">Desafio entre {data.challenge.teamCount} equipes. A organização distribui os participantes após a adesão.</p>}
      {data.challenge.collectiveGoalDays !== undefined && <p className="intg-lead">
        Meta coletiva de {validDaysLabel(data.challenge.collectiveGoalDays)}.{' '}
        Cada participante pode somar um dia válido por dia do desafio.
      </p>}
      {data.challenge.individualGoalDays !== undefined && <p className="intg-lead">
        Meta individual de {validDaysLabel(data.challenge.individualGoalDays)} por participante.
      </p>}
      <Problem>{join.error}</Problem>
      <Button type="button" variant="primary" disabled={join.busy} onClick={() => join.run(() => post('/join', { code }), open)}>
        {join.busy ? 'Entrando…' : 'Participar do desafio'}
      </Button>
    </>}
  </section>
}

function CreateChallenge({ create, limits }) {
  const action = useAction()
  const [dates, setDates] = useState(() => {
    const today = todayISO()
    return { startDate: today, endDate: today }
  })
  const [collectiveInput, setCollectiveInput] = useState('')
  const [withTeams, setWithTeams] = useState(false)
  const changeDate = event => {
    const { name, value } = event.currentTarget
    setDates(previous => ({ ...previous, [name]: value }))
  }
  const duration = daysInPeriod(dates)
  const maxCollectiveDays = duration >= 1 && duration <= limits.maxDays ? duration * limits.maxMembers : undefined
  const collectiveDays = Number(collectiveInput)
  const maxIndividualDays = Number.isSafeInteger(collectiveDays) && collectiveDays >= 1 && collectiveDays <= maxCollectiveDays
    ? Math.min(duration, collectiveDays) : null
  const submit = event => {
    event.preventDefault()
    const { firstTeam, secondTeam, ...body } = Object.fromEntries(new FormData(event.currentTarget))
    body.title = body.title.trim()
    body.rules = body.rules.trim()
    body.timeZone = body.timeZone.trim()
    for (const field of ['collectiveGoalDays', 'individualGoalDays']) {
      if (body[field]) body[field] = Number(body[field])
      else delete body[field]
    }
    if (withTeams) body.teamNames = [firstTeam, secondTeam]
    action.run(() => publishWithRules(() => post('', body)), create)
  }
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'America/Sao_Paulo'
  return <form className="card" onSubmit={submit}>
    <h2>Novo desafio privado</h2>
    <Field label="Nome do desafio"><TextField name="title" maxLength={80} required /></Field>
    <Field label="Regulamento"><TextArea name="rules" maxLength={2000} rows={4} required /></Field>
    <Field label="Primeiro dia"><TextField name="startDate" type="date" value={dates.startDate} onChange={changeDate} required /></Field>
    <Field label="Último dia"><TextField name="endDate" type="date" value={dates.endDate} onChange={changeDate} required /></Field>
    <Field label="Fuso horário"><TextField name="timeZone" defaultValue={zone} maxLength={80} required autoCapitalize="none" spellCheck={false} /></Field>
    <p className="intg-lead">O desafio pode durar até {limits.maxDays} dias. O fuso define quando começa um novo dia para todos os participantes.</p>
    {limits.maxTeams >= 2 && <label className="row" style={{ alignItems: 'start', marginBottom: 14 }}>
      <input type="checkbox" checked={withTeams} onChange={event => setWithTeams(event.currentTarget.checked)} />
      <span>Desafio entre equipes</span>
    </label>}
    {withTeams && <>
      <Field label="Nome da primeira equipe"><TextField name="firstTeam" maxLength={limits.maxTeamNameLength} required /></Field>
      <Field label="Nome da segunda equipe"><TextField name="secondTeam" maxLength={limits.maxTeamNameLength} required /></Field>
    </>}
    <Field label="Meta coletiva em dias válidos (opcional)">
      <TextField name="collectiveGoalDays" type="number" min={1} max={maxCollectiveDays} step={1} inputMode="numeric"
        value={collectiveInput} onChange={event => setCollectiveInput(event.currentTarget.value)} aria-describedby="collective-goal-help" />
    </Field>
    <p className="intg-lead" id="collective-goal-help">
      Cada participante soma um dia válido quando seu check-in é aprovado.
      {maxCollectiveDays > 0 && ` Neste período, a meta pode ser de até ${goalNumber.format(maxCollectiveDays)} dias válidos somados pela turma.`}
    </p>
    {maxIndividualDays !== null && <>
      <Field label="Meta individual em dias válidos (opcional)">
        <TextField name="individualGoalDays" type="number" min={1} max={maxIndividualDays} step={1} inputMode="numeric" aria-describedby="individual-goal-help" />
      </Field>
      <p className="intg-lead" id="individual-goal-help">Proponha até {validDaysLabel(maxIndividualDays)} por participante.</p>
    </>}
    <Problem>{action.error}</Problem>
    <Button type="submit" variant="primary" disabled={action.busy}>{action.busy ? 'Criando…' : 'Criar desafio'}</Button>
  </form>
}

function ChallengeIndex({ index, open, preview, retry }) {
  const [creating, setCreating] = useState(false)
  const submit = event => {
    event.preventDefault()
    const code = String(new FormData(event.currentTarget).get('code')).trim()
    if (code) preview(code)
  }
  return <>
    <form className="card" onSubmit={submit}>
      <h2>Entrar com um convite</h2>
      <Field label="Código do convite"><TextField name="code" required maxLength={22} autoCapitalize="none" autoComplete="off" spellCheck={false} /></Field>
      <Button type="submit">Ver regulamento</Button>
    </form>
    {index.loading && <p role="status">Carregando desafios…</p>}
    <Problem>{index.error && message(index.error, 'Não foi possível carregar seus desafios.')}</Problem>
    {index.error && <Button type="button" onClick={retry}>Tentar novamente</Button>}
    {index.data && <>
      <Section title="Meus desafios">
        {index.data.challenges.map(challenge => <Row key={challenge.id} title={challenge.title} icon="trophy"
          subtitle={`${PHASE[challenge.phase]} · ${members(challenge.memberCount)}${challenge.teamCount ? ` · ${challenge.teamCount} equipes` : ''}`} accessory="chevron"
          onClick={() => open({ challenge })} />)}
        {!index.data.challenges.length && <Row title="Você ainda não participa de um desafio." />}
      </Section>
      {creating ? <CreateChallenge create={open} limits={index.data.limits} />
        : <div className="row community-rules-actions">
          <Button type="button" icon="plus" variant="primary" onClick={() => setCreating(true)}>Novo desafio</Button>
          <CommunityRulesButton />
        </div>}
    </>}
  </>
}

function inviteLink(code) {
  const server = (remoteAuth()?.base || location.origin + appBase()).replace(/\/+$/, '')
  const publicLink = server === BUDBOOST_ORIGIN ? budboostAppLink('challenge', code) : null
  return publicLink || server + '/#' + challengeInvitePath(encodeURIComponent(code))
}

function InviteTools({ challenge, invite, save, notify, busy }) {
  const action = useAction()
  const generate = () => action.run(() => post('/invite', { id: challenge.id }), ({ invite }) => save(invite))
  const replace = () => confirmSheet({
    title: 'Gerar um novo convite?', message: 'O link anterior será invalidado. As pessoas que já entraram continuam no desafio.',
    confirmText: 'Gerar convite', cancelText: 'Cancelar', onConfirm: generate,
  })
  const link = invite && inviteLink(invite.code)
  return <section className="card" aria-labelledby="challenge-invite-title">
    <h2 id="challenge-invite-title">Convite</h2>
    {link && <>
      <p className="intg-url">{link}</p>
      <p className="intg-lead">Válido até {new Date(invite.expiresAt).toLocaleString('pt-BR', { timeZone: challenge.timeZone })} no fuso do desafio.</p>
      <Button type="button" icon="copy" onClick={async () => notify(await copyText(link) ? 'Link copiado.' : 'Selecione e copie o link acima.')}>
        Copiar convite
      </Button>
    </>}
    <Problem>{action.error}</Problem>
    <Button type="button" variant="ghost" disabled={busy || action.busy} onClick={replace}>
      {action.busy ? 'Gerando…' : 'Gerar novo convite'}
    </Button>
  </section>
}

function workoutsToday(workouts, challenge) {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: challenge.timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
  })
  return workouts.filter(workout => {
    if (!workout?.id) return false
    const time = timestampOf(workout.end ?? workout.start)
    if (time === null || Math.abs(time) >= 8.64e15) return workout.d === challenge.today
    const parts = Object.fromEntries(formatter.formatToParts(time).map(part => [part.type, part.value]))
    return `${parts.year}-${parts.month}-${parts.day}` === challenge.today
  })
}

function CheckinForm({ challenge, userId, initialWorkout, limits, done }) {
  const audienceHint = useId()
  const effortField = useId()
  const effortHint = `${effortField}-help`
  const allWorkouts = useStore(s => s.S?.workouts)
  const workouts = useMemo(() => workoutsToday(allWorkouts || [], challenge), [allWorkouts, challenge])
  const initial = workouts.some(workout => workout.id === initialWorkout) ? initialWorkout : ''
  const action = useAction()
  const submit = event => {
    event.preventDefault()
    const fields = new FormData(event.currentTarget)
    const file = fields.get('photo')
    const shareWithGroup = fields.has('share')
    const workoutId = fields.get('workout')
    const perceivedEffort = Number(fields.get('perceivedEffort'))
    action.run(() => publishWithRules(async stillHere => {
      if (!file?.size) throw new Error('Escolha uma foto para fazer o check-in.')
      const photo = await prepareChallengePhoto(file, limits)
      stillHere()
      if (useStore.getState().user?.id !== userId) throw new Error('A conta mudou. Escolha a foto novamente.')
      return post('/checkin', { id: challenge.id, photo, shareWithGroup, ...(workoutId ? { workoutId } : {}),
        ...(effortLabel(perceivedEffort) ? { perceivedEffort } : {}) })
    }), () => done('Check-in enviado para validação.'))
  }
  return <form className="card" onSubmit={submit}>
    <h2>Check-in de hoje · {dateLabel(challenge.today)}</h2>
    <Field label="Foto da atividade"><input className="field" name="photo" type="file" accept="image/*" required disabled={action.busy} /></Field>
    {workouts.length > 0 && <Field label="Vincular treino registrado (opcional)">
      <select className="field" name="workout" defaultValue={initial} disabled={action.busy}>
        <option value="">Sem vincular treino</option>
        {workouts.map(workout => <option key={workout.id} value={workout.id}>{workout.name || 'Treino registrado'}</option>)}
      </select>
    </Field>}
    <div className="intg-field">
      <label className="intg-label" htmlFor={effortField}>Esforço percebido (opcional)</label>
      <select className="field" id={effortField} name="perceivedEffort" defaultValue="" aria-describedby={effortHint} disabled={action.busy}>
        <option value="">Sem nota de esforço</option>
        {effortLabels.map((label, i) => <option key={label} value={i + 1}>{i + 1} {label}</option>)}
      </select>
      <span className="small muted" id={effortHint}>Só você vê a nota em Meu progresso, mesmo se compartilhar a foto.</span>
    </div>
    <p className="intg-lead">Você e quem organiza o desafio podem ver a foto.</p>
    <label className="row" style={{ alignItems: 'start' }}>
      <input type="checkbox" name="share" aria-describedby={audienceHint} disabled={action.busy} />
      <span>Mostrar a foto aos participantes após a aprovação</span>
    </label>
    <p className="small muted" id={audienceHint}>{checkinAudienceHint}</p>
    <Problem>{action.error}</Problem>
    <Button type="submit" variant="primary" disabled={action.busy}>{action.busy ? 'Enviando…' : 'Enviar check-in'}</Button>
  </form>
}

function CheckinPhoto({ challengeId, checkinId, maxBytes, name }) {
  const [photo, setPhoto] = useState(null)
  useEffect(() => {
    let active = true
    let url
    apiBlob(path('/photo', { id: challengeId, checkinId }), { expectSize: maxBytes }).then(blob => {
      if (!active) return
      url = URL.createObjectURL(new Blob([blob], { type: 'image/png' }))
      setPhoto({ url })
    }).catch(error => { if (active) setPhoto({ error }) })
    return () => {
      active = false
      if (url) URL.revokeObjectURL(url)
    }
  }, [challengeId, checkinId, maxBytes])
  if (!photo) return <p role="status">Carregando foto…</p>
  if (photo.error) return <Problem>{message(photo.error, 'Não foi possível abrir a foto.')}</Problem>
  return <img src={photo.url} alt={`Foto do check-in de ${name}`} style={{ display: 'block', maxWidth: '100%', maxHeight: '55vh', borderRadius: 8, marginTop: 12 }} />
}

function CheckinEntry({ entry, challenge, own, showing, toggle, done, maxBytes, userId, socialEnabled, initialCommentsOpen,
  reactionUpdate, onReaction }) {
  const audienceHint = useId()
  const action = useAction()
  const [rejecting, setRejecting] = useState(false)
  const identity = { id: challenge.id, checkinId: entry.id }
  const review = (status, reason) => action.run(() => post('/review', { ...identity, status, ...(reason ? { reason } : {}) }),
    () => done(status === 'approved' ? 'Check-in aprovado.' : 'Check-in rejeitado.'))
  const reject = event => {
    event.preventDefault()
    review('rejected', String(new FormData(event.currentTarget).get('reason')).trim())
  }
  const withdraw = () => confirmSheet({
    title: 'Retirar o check-in?', message: 'A foto e a pontuação deste envio serão removidas.',
    confirmText: 'Retirar', cancelText: 'Cancelar', danger: true,
    onConfirm: () => action.run(() => post('/withdraw', identity), () => done('Check-in retirado.')),
  })
  const changeAudience = () => {
    const shareWithGroup = !entry.shareWithGroup
    const update = () => api(path('/audience'), { method: 'PATCH', body: JSON.stringify({ ...identity, shareWithGroup }) })
    return action.run(() => shareWithGroup ? publishWithRules(update) : update(),
      () => done(shareWithGroup ? 'Compartilhamento atualizado.' : 'Foto retirada do feed do grupo.'))
  }
  const name = own ? 'Você' : person(entry.user)
  const canReview = challenge.isOrganizer && (entry.status === 'pending' || !!challenge.teamCount)
  const canReject = canReview && entry.status !== 'rejected'
  const canChangeAudience = socialEnabled && own && (entry.shareWithGroup || entry.audienceLocked !== true)
  const published = entry.status === 'approved' && entry.shareWithGroup === true && entry.audienceLocked !== true
  const debut = published && entry.debut === true
  const initials = name.trim().split(/\s+/).slice(0, 2).map(part => Array.from(part)[0]).join('').toLocaleUpperCase('pt-BR')
  return <article className="card challenge-feed-entry">
    <div className="challenge-entry-top">
      <span className="challenge-entry-avatar" aria-hidden="true">{initials}</span>
      <div><h4>{name}</h4><p className="intg-lead">{STATUS[entry.status]}</p>{debut && <ChallengeDebut />}</div>
    </div>
    {(own || challenge.isOrganizer) && <p className="muted">
      {entry.shareWithGroup && entry.status === 'approved' ? 'Foto compartilhada no grupo' : 'Foto restrita ao participante e à organização'}
    </p>}
    {entry.reason && <p style={{ overflowWrap: 'anywhere' }}>Motivo da rejeição · {entry.reason}</p>}
    <div className="row" style={{ flexWrap: 'wrap' }}>
      <Button type="button" variant="tinted" aria-expanded={showing} onClick={toggle}>{showing ? 'Fechar foto' : 'Ver foto'}</Button>
      {canReview && entry.status !== 'approved' && <Button type="button" variant="tinted" disabled={action.busy} onClick={() => review('approved')}>
        {entry.status === 'rejected' ? 'Aprovar novamente' : 'Aprovar'}
      </Button>}
      {canReject && <Button type="button" variant="ghost" disabled={action.busy} aria-expanded={rejecting} onClick={() => setRejecting(v => !v)}>
        {entry.status === 'approved' ? 'Reverter aprovação' : 'Rejeitar'}
      </Button>}
      {own && <Button type="button" variant="danger" disabled={action.busy} onClick={withdraw}>Retirar check-in</Button>}
      {canChangeAudience && <Button type="button" variant="ghost" disabled={action.busy}
        aria-describedby={!entry.shareWithGroup ? audienceHint : undefined} onClick={changeAudience}>
        {entry.shareWithGroup ? 'Tornar foto privada' : 'Compartilhar foto com o grupo'}
      </Button>}
    </div>
    {canChangeAudience && !entry.shareWithGroup && <p className="small muted" id={audienceHint}>{checkinAudienceHint}</p>}
    {showing && <CheckinPhoto challengeId={challenge.id} checkinId={entry.id} maxBytes={maxBytes} name={person(entry.user)} />}
    {canReject && rejecting && <form onSubmit={reject} style={{ marginTop: 12 }}>
      <Field label="Motivo da rejeição"><TextArea name="reason" maxLength={240} rows={2} required /></Field>
      <Button type="submit" variant="danger" disabled={action.busy}>Confirmar rejeição</Button>
    </form>}
    {socialEnabled && own && entry.audienceLocked === true && <p className="small muted">A organização ocultou esta foto do grupo.</p>}
    {published && entry.social &&
      <CheckinSocial identity={identity} value={entry.social} userId={userId} own={own} debut={debut && !own} initialCommentsOpen={initialCommentsOpen}
        reactionUpdate={reactionUpdate} onReaction={onReaction}
        onUnavailable={() => done('As interações deste check-in não estão disponíveis.')} />}
    <Problem>{action.error}</Problem>
  </article>
}

function MoreCheckins({ id, offset, append, filter }) {
  const action = useAction()
  const load = async () => {
    const page = await api(path('/detail', { id, offset, ...(filter === 'following' ? { feed: 'following' } : {}) }))
    if (!Array.isArray(page?.checkins)) throw new Error('Não foi possível carregar mais check-ins.')
    return page
  }
  return <>
    <Problem>{action.error}</Problem>
    <Button type="button" disabled={action.busy} onClick={() => action.run(load, append)}>
      {action.busy ? 'Carregando…' : 'Ver mais check-ins'}
    </Button>
  </>
}

function GoalProgressCard({ title, goal, progress, hint, achieved, className = 'card', children }) {
  const titleId = useId()
  return <section className={className} aria-labelledby={titleId}>
    <h2 id={titleId}>{title}</h2>
    {progress && <>
      <p>{goalNumber.format(progress.completedDays)} de {validDaysLabel(goal)}</p>
      <progress aria-labelledby={titleId} value={progress.completedDays} max={goal} style={{ width: '100%', accentColor: 'var(--acc)' }} />
      <p className="small muted">{progress.reached ? achieved : hint}</p>
    </>}
    {children}
  </section>
}

function CollectiveGoal({ goal, progress }) {
  return <GoalProgressCard title={progress.reached ? 'Meta coletiva alcançada' : 'Meta coletiva em andamento'}
    className={`card challenge-card challenge-collective-goal${progress.reached ? ' is-reached' : ''}`} goal={goal} progress={progress}
    hint="Cada participante pode somar um dia aprovado por dia do desafio."
    achieved="A turma completou a meta de dias aprovados." />
}

function IndividualGoal({ challenge, progress, done }) {
  const [editing, setEditing] = useState(false)
  const action = useAction()
  const canEdit = challenge.isOrganizer && challenge.phase !== 'ended'
  if (!progress && !canEdit) return null
  const limit = Math.min(daysInPeriod(challenge), challenge.collectiveGoalDays)
  const save = individualGoalDays => action.run(() => api(path('/individual-goal'), {
    method: 'PATCH', body: JSON.stringify({ id: challenge.id, individualGoalDays }),
  }), () => done(individualGoalDays === null ? 'Meta individual removida.' : 'Meta individual salva.'))
  const submit = event => {
    event.preventDefault()
    save(Number(new FormData(event.currentTarget).get('individualGoalDays')))
  }
  return <GoalProgressCard title={progress ? 'Sua meta no desafio' : 'Meta individual'} goal={challenge.individualGoalDays} progress={progress}
    hint="Cada dia com check-in aprovado conta para sua meta." achieved="Você atingiu sua meta no desafio.">
    {canEdit && (editing ? <form onSubmit={submit}>
      <Field label="Dias válidos por participante">
        <TextField name="individualGoalDays" type="number" min={1} max={limit} step={1} inputMode="numeric" required defaultValue={challenge.individualGoalDays} />
      </Field>
      <p className="intg-lead">Você pode propor até {validDaysLabel(limit)} por participante.</p>
      <Problem>{action.error}</Problem>
      <div className="row" style={{ flexWrap: 'wrap' }}>
        <Button type="submit" variant="primary" disabled={action.busy}>Salvar meta individual</Button>
        {challenge.individualGoalDays && <Button type="button" variant="ghost" disabled={action.busy} onClick={() => save(null)}>Remover meta individual</Button>}
        <Button type="button" variant="ghost" disabled={action.busy} onClick={() => setEditing(false)}>Cancelar</Button>
      </div>
    </form> : <Button type="button" variant="ghost" onClick={() => setEditing(true)}>{challenge.individualGoalDays ? 'Editar meta individual' : 'Definir meta individual'}</Button>)}
  </GoalProgressCard>
}

function TeamManager({ challengeId, ranking, unassigned, limits, done }) {
  const action = useAction()
  const canAdd = ranking.length < limits.maxTeams
  const [editId, setEditId] = useState(canAdd ? '' : ranking[0].team.id)
  const editing = ranking.find(row => row.team.id === editId)
  const [name, setName] = useState(editing?.team.name ?? '')
  const [assignment, setAssignment] = useState({ userId: '', teamId: '' })
  const roster = [
    ...unassigned.map(member => ({ member, team: null })),
    ...ranking.flatMap(({ team, members }) => members.map(member => ({ member, team }))),
  ]
  const request = (change, notice) => {
    const saveChange = () => api(path('/teams'), { method: 'PATCH', body: JSON.stringify({ id: challengeId, ...change }) })
    return action.run(() => change.operation === 'create' || change.operation === 'rename' ? publishWithRules(saveChange) : saveChange(),
      () => done(notice))
  }
  const changeEditing = event => {
    const id = event.currentTarget.value
    setEditId(id)
    setName(ranking.find(row => row.team.id === id)?.team.name ?? '')
  }
  const save = event => {
    event.preventDefault()
    if (editing) request({ operation: 'rename', teamId: editId, name }, 'Nome da equipe atualizado.')
    else request({ operation: 'create', name }, 'Equipe criada.')
  }
  const remove = () => confirmSheet({
    title: `Remover a equipe ${editing.team.name}?`, confirmText: 'Remover equipe', cancelText: 'Cancelar', danger: true,
    onConfirm: () => request({ operation: 'remove', teamId: editId }, 'Equipe removida.'),
  })
  const selectMember = event => {
    const userId = event.currentTarget.value
    setAssignment({ userId, teamId: roster.find(({ member }) => member.id === userId)?.team?.id ?? '' })
  }
  const saveAssignment = event => {
    event.preventDefault()
    request({ operation: 'assign', userId: assignment.userId, teamId: assignment.teamId || null }, 'Distribuição atualizada.')
  }
  const canRemove = editing && ranking.length > 2 && !editing.members.length && !editing.points
  return <>
    <form className="card" onSubmit={save}>
      <h3>Editar equipes</h3>
      <Field label="Equipe para editar">
        <select className="field" value={editId} onChange={changeEditing}>
          {canAdd && <option value="">Nova equipe</option>}
          {ranking.map(({ team }) => <option key={team.id} value={team.id}>{team.name}</option>)}
        </select>
      </Field>
      <Field label="Nome da equipe">
        <TextField value={name} onChange={event => setName(event.currentTarget.value)} maxLength={limits.maxTeamNameLength} required />
      </Field>
      <div className="row" style={{ flexWrap: 'wrap' }}>
        <Button type="submit" variant="primary" disabled={action.busy}>{editing ? 'Salvar nome da equipe' : 'Adicionar equipe'}</Button>
        {canRemove && <Button type="button" variant="danger" disabled={action.busy} onClick={remove}>Remover equipe</Button>}
      </div>
    </form>
    <form className="card" onSubmit={saveAssignment}>
      <h3>Distribuir participantes</h3>
      <Field label="Participante">
        <select className="field" value={assignment.userId} onChange={selectMember} required>
          <option value="">Selecione um participante</option>
          {roster.map(({ member, team }) => <option key={member.id} value={member.id}>{person(member)} · {team?.name ?? 'Sem equipe'}</option>)}
        </select>
      </Field>
      <Field label="Equipe do participante">
        <select className="field" value={assignment.teamId} onChange={event => setAssignment({ ...assignment, teamId: event.currentTarget.value })}>
          <option value="">Sem equipe</option>
          {ranking.map(({ team }) => <option key={team.id} value={team.id}>{team.name}</option>)}
        </select>
      </Field>
      <Button type="submit" variant="primary" disabled={action.busy || !assignment.userId}>Salvar equipe do participante</Button>
    </form>
    <Problem>{action.error}</Problem>
  </>
}

function ChallengeTeams({ challenge, ranking, unassigned, userId, limits, managerOpen, toggleManager, done }) {
  const managerId = useId()
  const viewerTeam = ranking.find(row => row.members.some(member => member.id === userId))?.team
  const roster = list => <span style={{ overflowWrap: 'anywhere' }}>{list.map(member => member.id === userId ? 'Você' : person(member)).join(', ')}</span>
  const canManage = challenge.isOrganizer && challenge.phase !== 'ended' && !!limits?.maxTeams
  return <section aria-labelledby="challenge-teams-title" style={{ marginBottom: 16 }}>
    <h2 className="sec" id="challenge-teams-title">Ranking das equipes</h2>
    <p className="intg-intro">Cada participante soma um ponto por dia com check-in aprovado para a equipe do envio. A transferência vale para os envios seguintes. Empates dividem a posição.</p>
    <p className="intg-intro">A pontuação é recalculada quando um check-in perde a aprovação, é retirado ou alguém sai do desafio.</p>
    <p className="intg-intro">{viewerTeam ? `Sua equipe é ${viewerTeam.name}.` : 'Você está sem equipe. Enquanto aguarda a distribuição, seus envios contam para o ranking individual e para a meta coletiva, se houver.'}</p>
    <Section>
      {ranking.map(row => <Row key={row.team.id} title={`${row.rank}º · ${row.team.name}`} value={points(row.points)}
        subtitle={row.members.length ? roster(row.members) : 'Equipe sem participantes'} />)}
      {unassigned.length > 0 && <Row title="Sem equipe" subtitle={roster(unassigned)} />}
    </Section>
    {canManage && <>
      <Button type="button" variant="tinted" aria-expanded={managerOpen} aria-controls={managerId} onClick={toggleManager}>
        {managerOpen ? 'Fechar gerenciamento' : 'Gerenciar equipes'}
      </Button>
      <div id={managerId} hidden={!managerOpen} style={{ marginTop: 12 }}>
        {managerOpen && <TeamManager challengeId={challenge.id} ranking={ranking} unassigned={unassigned} limits={limits} done={done} />}
      </div>
    </>}
  </section>
}

function CheckinTimeline({ current, challenge, userId, limits, done, socialEnabled, filter, selectedId, selected, fromWeekly,
  reactionUpdates, onReaction }) {
  const [feed, setFeed] = useState({ checkins: current.checkins, next: current.nextOffset })
  const [photo, setPhoto] = useState(null)
  const noticeHeading = useRef(null)
  useEffect(() => { if (selected.data?.checkin) noticeHeading.current?.focus() }, [selected.data])
  useEffect(() => {
    if (!photo) return
    const closePhoto = () => { if (document.visibilityState === 'hidden') setPhoto(null) }
    document.addEventListener('visibilitychange', closePhoto)
    return () => document.removeEventListener('visibilitychange', closePhoto)
  }, [photo])
  const feedByDay = useMemo(() => {
    const groups = new Map()
    for (const entry of feed.checkins) {
      if (entry.id === selectedId) continue
      if (!groups.has(entry.day)) groups.set(entry.day, [])
      groups.get(entry.day).push(entry)
    }
    return [...groups]
  }, [feed.checkins, selectedId])
  const append = page => setFeed(previous => {
    const merged = new Map(previous.checkins.map(entry => [entry.id, entry]))
    for (const entry of page.checkins) merged.set(entry.id, entry)
    return { checkins: [...merged.values()], next: page.nextOffset }
  })
  const renderEntry = entry => <CheckinEntry key={entry.id} entry={entry} challenge={challenge} userId={userId}
    own={entry.user.id === userId} showing={photo === entry.id} toggle={() => setPhoto(old => old === entry.id ? null : entry.id)}
    done={done} maxBytes={limits?.photoBytes ?? 1024 * 1024} socialEnabled={socialEnabled} initialCommentsOpen={entry.id === selectedId}
    reactionUpdate={reactionUpdates.get(entry.id)} onReaction={onReaction} />
  return <>
    {selectedId && <div className="challenge-notice-entry">
      {selected.loading && <p role="status">{fromWeekly ? 'Carregando check-in…' : 'Carregando atividade do aviso…'}</p>}
      <Problem>{selected.error && 'Esta atividade não está mais disponível no desafio.'}</Problem>
      {selected.data?.checkin && <><h3 ref={noticeHeading} tabIndex={-1}>{fromWeekly ? 'Check-in do resumo' : 'Atividade do aviso'}</h3>{renderEntry(selected.data.checkin)}</>}
    </div>}
    {!feedByDay.length && !selectedId && <div className="card challenge-card challenge-empty">
      <Icon name="camera" size={25} />
      <p>{filter === 'following' ? 'Nenhum check-in compartilhado por quem você segue.' : 'Nenhum check-in para mostrar.'}</p>
    </div>}
    {feedByDay.map(([day, entries]) => <div key={day}>
      <h3 className="challenge-feed-day"><time dateTime={day}>{feedDate.format(Date.parse(day))}</time></h3>
      {entries.map(renderEntry)}
    </div>)}
    {feed.next != null && <MoreCheckins key={feed.next} id={challenge.id} offset={feed.next} append={append} filter={filter} />}
  </>
}

function ChallengeFeed({ current, filter, setFilter, peopleOpen, togglePeople, reportsOpen, toggleReports,
  userId, limits, done, checkinId, weekStart, setWeek, openWeeklyCheckin, achievementId, openAchievement,
  reactionUpdates, onReaction, weeklyPage, selectWeeklyPage, retryWeeklyPage }) {
  const { challenge, ranking, relationships } = current
  const socialEnabled = Array.isArray(relationships?.following) && Array.isArray(relationships?.blocked)
  const following = socialEnabled && filter === 'following'
  const [attempt, setAttempt] = useState(0)
  const filtered = useRequest(following ? path('/detail', { id: challenge.id, feed: 'following' }) : null, attempt)
  const selected = useRequest(checkinId ? path('/checkin', { id: challenge.id, checkinId }) : null)
  const currentWeek = challengeWeekOf(challenge.today)
  const recapWeek = weekStart || currentWeek
  const cursor = weeklyPage.weekStart === recapWeek ? weeklyPage.cursor : null
  const weekly = useRequest(recapWeek ? path('/weekly', { id: challenge.id, weekStart: recapWeek, ...(cursor ? { cursor } : {}) }) : null,
    weeklyPage.revision)
  const shown = following ? filtered.data : current
  const feedHeading = useRef(null)
  const peopleId = useId()
  const reportsId = useId()
  return <>
    <ChallengeWeekly challengeId={challenge.id} currentWeek={currentWeek} weekStart={recapWeek}
      ended={challenge.phase === 'ended'} endWeek={challengeWeekOf(challenge.endDate)}
      result={weekly} selectWeek={setWeek} openCheckin={openWeeklyCheckin} openFeed={() => feedHeading.current?.focus()}
      cursor={cursor} selectPage={selectWeeklyPage} retry={retryWeeklyPage} reactionUpdates={reactionUpdates} onReaction={onReaction} />
    {(current.activityAlerts || achievementId) && <ChallengeAchievementWall challengeId={challenge.id}
      publicationId={achievementId} openAchievement={openAchievement} />}
    <section aria-labelledby="challenge-feed-title">
      <h2 className="sec" id="challenge-feed-title" tabIndex={-1} ref={feedHeading}>Check-ins</h2>
      {socialEnabled && <div className="challenge-feed-tools">
        <div className="challenge-feed-filters" role="group" aria-label="Filtrar check-ins">
          <Button type="button" variant={!following ? 'tinted' : 'ghost'} aria-pressed={!following} onClick={() => setFilter('all')}>Todos</Button>
          <Button type="button" variant={following ? 'tinted' : 'ghost'} aria-pressed={following} onClick={() => setFilter('following')}>Seguindo</Button>
        </div>
        <div className="challenge-social-actions">
          <Button type="button" icon="personCircle" variant="ghost" aria-expanded={peopleOpen} aria-controls={peopleOpen ? peopleId : undefined}
            onClick={togglePeople}>Pessoas</Button>
          {challenge.isOrganizer && <Button type="button" icon="flag" variant="ghost" aria-expanded={reportsOpen}
            aria-controls={reportsOpen ? reportsId : undefined} onClick={toggleReports}>Denúncias</Button>}
        </div>
      </div>}
      {socialEnabled && peopleOpen && <div id={peopleId}><ChallengePeople challengeId={challenge.id} ranking={ranking}
        userId={userId} relationships={relationships} done={done} /></div>}
      {socialEnabled && challenge.isOrganizer && reportsOpen && <div id={reportsId}><ChallengeReports challengeId={challenge.id} done={done} /></div>}
      {filtered.loading && <p role="status">Carregando os check-ins de quem você segue…</p>}
      <Problem>{filtered.error && message(filtered.error, 'Não foi possível carregar este filtro.')}</Problem>
      {filtered.error && <Button type="button" onClick={() => setAttempt(n => n + 1)}>Tentar filtro novamente</Button>}
      {shown && <CheckinTimeline key={(following ? 'following' : 'all') + (checkinId || '')} current={shown}
        challenge={challenge} userId={userId} limits={limits} done={done}
        socialEnabled={socialEnabled} filter={filter} selected={selected} selectedId={checkinId} fromWeekly={!!weekStart}
        reactionUpdates={reactionUpdates} onReaction={onReaction} />}
    </section>
  </>
}

function ChallengePanel({ current, userId, workout, limits, invite, saveInvite, done, close, notify, managerOpen, toggleManager,
  section, setSection, refresh, feedControls, checkinId, weekStart, achievementId, weeklyPage, selectWeeklyPage, retryWeeklyPage }) {
  const { challenge, ranking, collectiveProgress, individualProgress } = current
  const [formOpen, setFormOpen] = useState(Boolean(workout))
  const [reactionUpdates, setReactionUpdates] = useState(() => new Map())
  const onReaction = (id, { myReaction, reactionCounts }) =>
    setReactionUpdates(previous => new Map(previous).set(id, { myReaction, reactionCounts }))
  const form = useRef(null)
  const action = useAction()
  const ownTodayStatus = current.ownTodayStatus ??
    current.checkins.find(entry => entry.user.id === userId && entry.day === challenge.today)?.status
  const canCheckin = challenge.phase === 'open' && (!ownTodayStatus || ownTodayStatus === 'rejected')
  const showForm = canCheckin && formOpen && section === 'feed'
  const sections = challengeSections.filter(item => sectionAvailable(item, current))
  useEffect(() => { if (showForm) form.current?.focus() }, [showForm, limits])
  const openCheckin = () => {
    setSection('feed')
    setFormOpen(!showForm)
  }
  const actionLabel = challenge.isOrganizer ? 'Excluir desafio' : 'Sair do desafio'
  const leave = () => confirmSheet({
    title: actionLabel + '?', confirmText: actionLabel, cancelText: 'Cancelar', danger: true,
    message: challenge.isOrganizer ? 'O grupo, as fotos e a classificação serão apagados.' : 'Seus check-ins e sua pontuação serão removidos do grupo.',
    onConfirm: () => action.run(() => challenge.isOrganizer ? api(path('', { id: challenge.id }), { method: 'DELETE' }) : post('/leave', { id: challenge.id }),
      () => close(challenge.isOrganizer ? 'Desafio excluído.' : 'Você saiu do desafio.')),
  })
  return <>
    <ChallengeHero challenge={challenge} personal={ranking.find(entry => entry.user.id === userId)}
      canCheckin={canCheckin && !!limits} status={ownTodayStatus} formOpen={showForm}
      openCheckin={openCheckin} refresh={refresh} />
    <nav className="challenge-navigation" data-sections={sections.length} aria-label="Seções do desafio">
      {sections.map(item => <button type="button" key={item.id} aria-pressed={section === item.id}
        onClick={() => setSection(item.id)}>
        <Icon name={item.icon} /><span>{item.label}</span>
      </button>)}
    </nav>
    {section === 'feed' && <>
      <div id="challenge-checkin-form" ref={form} tabIndex={-1} className="challenge-checkin-form" hidden={!showForm || !limits}>
        {showForm && limits && <CheckinForm challenge={challenge} userId={userId} initialWorkout={workout} limits={limits} done={done} />}
      </div>
      {challenge.collectiveGoalDays !== undefined && collectiveProgress &&
        <CollectiveGoal goal={challenge.collectiveGoalDays} progress={collectiveProgress} />}
      <ChallengeFeed current={current} userId={userId} limits={limits} done={done} checkinId={checkinId} weekStart={weekStart}
        achievementId={achievementId} openAchievement={id => setSection('feed', null, null, id)}
        reactionUpdates={reactionUpdates} onReaction={onReaction}
        weeklyPage={weeklyPage} selectWeeklyPage={cursor => {
          selectWeeklyPage(cursor)
          if (checkinId && weekStart) setSection('feed', null, weekStart)
        }} retryWeeklyPage={retryWeeklyPage}
        setWeek={week => setSection('feed', null, week)} openWeeklyCheckin={(selected, week) => {
          feedControls.setFilter('all')
          setSection('feed', selected, week)
        }}
        {...feedControls} setFilter={value => { feedControls.setFilter(value); if (checkinId) setSection('feed') }} />
    </>}
    {section === 'alerts' && <ChallengeAlerts challengeId={challenge.id} reactionUpdates={reactionUpdates} onReaction={onReaction}
      openActivity={({ section: target = 'feed', checkinId, achievementPublicationId }) => {
        if (target === 'feed' && !achievementPublicationId) {
          feedControls.setFilter('all')
          if (!checkinId) refresh()
        }
        setSection(target, checkinId, undefined, achievementPublicationId)
      }} />}
    {section === 'pair' && <ChallengePair challengeId={challenge.id} />}
    {section === 'ranking' && <>
      <ChallengeRanking ranking={ranking} userId={userId} withTeams={!!current.teamRanking} />
      {current.teamRanking && <ChallengeTeams challenge={challenge} ranking={current.teamRanking} unassigned={current.unassignedMembers}
        userId={userId} limits={limits} managerOpen={managerOpen} toggleManager={toggleManager} done={done} />}
    </>}
    {section === 'progress' && <>
      <ChallengeCalendar challenge={challenge} approvedDays={current.ownApprovedDays} approvedActivity={current.ownApprovedActivity} />
      {challenge.collectiveGoalDays && <IndividualGoal challenge={challenge} progress={individualProgress} done={done} />}
    </>}
    {section === 'rules' && <>
      <ChallengeGroupStats stats={current.groupStats} />
      {challenge.collectiveGoalDays && collectiveProgress && <GoalProgressCard title="Meta coletiva" goal={challenge.collectiveGoalDays}
        progress={collectiveProgress} hint="Cada participante pode somar um dia válido por dia do desafio." achieved="A turma atingiu a meta." />}
      <section className="card challenge-card" aria-label="Sobre o desafio"><ChallengeRules challenge={challenge} /></section>
      {challenge.isOrganizer && challenge.phase !== 'ended' && <InviteTools challenge={challenge} invite={invite} save={saveInvite} notify={notify} busy={action.busy} />}
      <Problem>{action.error}</Problem>
      <Button type="button" variant="danger" disabled={action.busy} onClick={leave}>{actionLabel}</Button>
    </>}
  </>
}

function ChallengeDetail({ id, userId, workout, index, invite, saveInvite, close, notify, refreshIndex,
  requestedSection, setSection, checkinId, weekStart, achievementId }) {
  const [revision, setRevision] = useState(0)
  const [managerOpen, setManagerOpen] = useState(false)
  const [filter, setFilter] = useState('all')
  const [peopleOpen, setPeopleOpen] = useState(false)
  const [reportsOpen, setReportsOpen] = useState(false)
  const [weeklyPage, setWeeklyPage] = useState({ weekStart: null, cursor: null, revision: 0 })
  const detail = useRequest(path('/detail', { id }), revision)
  const recapWeek = weekStart || challengeWeekOf(detail.data?.challenge?.today)
  // Reset before rendering the new week, without dropping the cursor during a detail refresh.
  if (recapWeek && recapWeek !== weeklyPage.weekStart) {
    setWeeklyPage({ weekStart: recapWeek, cursor: null, revision: weeklyPage.revision + 1 })
  }
  const selectWeeklyPage = cursor => setWeeklyPage(page => page.cursor === cursor ? page
    : { ...page, cursor, revision: page.revision + 1 })
  const retryWeeklyPage = () => setWeeklyPage(page => ({ ...page, revision: page.revision + 1 }))
  const refresh = () => setRevision(n => n + 1)
  const done = text => {
    notify(text)
    refresh()
  }
  const requested = challengeSections.find(item => item.id === requestedSection)
  const section = requested && sectionAvailable(requested, detail.data) ? requested.id : 'feed'
  const feedControls = { filter, setFilter, peopleOpen, reportsOpen, togglePeople: () => setPeopleOpen(open => !open),
    toggleReports: () => setReportsOpen(open => !open) }
  return <>
    {detail.loading && <p role="status">Carregando desafio…</p>}
    <Problem>{detail.error && message(detail.error, 'Não foi possível carregar o desafio.')}</Problem>
    <Problem>{index.error && detail.data && 'Não foi possível carregar os limites de envio da foto.'}</Problem>
    {detail.error && <Button type="button" onClick={refresh}>Tentar novamente</Button>}
    {index.error && detail.data && <Button type="button" onClick={refreshIndex}>Recarregar limites</Button>}
    {detail.data && <ChallengePanel key={revision} current={detail.data} userId={userId} workout={workout} limits={index.data?.limits}
        invite={invite} saveInvite={saveInvite} done={done} close={close} notify={notify}
        section={section} setSection={setSection} refresh={refresh} feedControls={feedControls} checkinId={checkinId} weekStart={weekStart}
        achievementId={achievementId} weeklyPage={weeklyPage} selectWeeklyPage={selectWeeklyPage} retryWeeklyPage={retryWeeklyPage}
        managerOpen={managerOpen} toggleManager={() => setManagerOpen(open => !open)} />}
  </>
}

function ChallengesForUser({ userId }) {
  const [params, setParams] = useSearchParams()
  useChallengeOpenReceipt(params, setParams, userId)
  const code = params.get('convite')
  const id = params.get('id')
  const workout = params.get('treino')
  const requestedSection = Object.keys(sectionParam).find(key => sectionParam[key] === params.get('aba')) || 'feed'
  const checkin = params.get('checkin')
  const checkinId = checkin && /^[A-Za-z0-9_-]{1,128}$/.test(checkin) ? checkin : null
  const achievement = params.get('conquista')
  const achievementId = requestedSection === 'feed' && !checkinId && /^[A-Za-z0-9_-]{1,128}$/.test(achievement ?? '') ? achievement : null
  const weekStart = requestedSection === 'feed' ? validChallengeWeek(params.get('semana')) : null
  const [revision, setRevision] = useState(0)
  const [notice, setNotice] = useState('')
  const [createdInvite, setCreatedInvite] = useState(null)
  const index = useRequest(BASE, revision)
  const refreshIndex = () => setRevision(n => n + 1)
  const open = ({ challenge, invite }) => {
    if (invite) setCreatedInvite({ id: challenge.id, invite })
    if (invite || code) refreshIndex()
    setNotice('')
    setParams({ id: challenge.id, ...(workout ? { treino: workout } : {}) }, { replace: !!code })
  }
  const close = text => {
    setCreatedInvite(null)
    setNotice(text)
    refreshIndex()
    setParams({}, { replace: true })
  }
  const setSection = (next, selected, week, selectedAchievement) => setParams(previous => {
    const nextParams = new URLSearchParams(previous)
    const selectedWeek = next === 'feed' ? validChallengeWeek(week === undefined ? nextParams.get('semana') : week) : null
    if (next === 'feed' && !selected && !selectedWeek && !selectedAchievement) nextParams.delete('aba')
    else nextParams.set('aba', sectionParam[next])
    if (selected) nextParams.set('checkin', selected)
    else nextParams.delete('checkin')
    if (selectedAchievement) nextParams.set('conquista', selectedAchievement)
    else nextParams.delete('conquista')
    if (selectedWeek) nextParams.set('semana', selectedWeek)
    else nextParams.delete('semana')
    return nextParams
  }, { replace: true })
  return <>
    {(code || !id) && <header className="hdr"><div><h1>Desafios em grupo</h1></div></header>}
    {(id || code) && <div className="row" style={{ flexWrap: 'wrap', marginBottom: 12 }}>
      <Link className="btn plain" to={workout ? PAGE + '?' + new URLSearchParams({ treino: workout }) : PAGE}>
        <Icon name="chevronLeft" /><span>Meus desafios</span>
      </Link>
    </div>}
    {notice && <p role="status">{notice}</p>}
    {code ? <InvitePreview key={code} code={code} open={open} /> : id
      ? <ChallengeDetail key={id} id={id} userId={userId} workout={workout} index={index} refreshIndex={refreshIndex}
        invite={createdInvite?.id === id && createdInvite.invite} saveInvite={invite => setCreatedInvite({ id, invite })}
        close={close} notify={setNotice} requestedSection={requestedSection} setSection={setSection} checkinId={checkinId}
        weekStart={weekStart} achievementId={achievementId} />
      : <ChallengeIndex index={index} open={open} preview={convite => { setNotice(''); setParams({ convite }) }} retry={refreshIndex} />}
  </>
}

export default function BudBoostChallenges() {
  const userId = useStore(s => s.user?.id)
  if (userId) return <ChallengesForUser key={userId} userId={userId} />
  return <p role="status">Entre na sua conta BudBoost para ver os desafios.</p>
}
